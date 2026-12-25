/**
 * How the event's public page keeps up. Everyone reads the published file,
 * which costs the functions nothing. The API is asked only by staff whose copy
 * shows decks the public cannot see yet, by anyone the file cannot reach (not
 * published yet, or a local server), and once for each change the console in
 * another tab of this browser announces before the file has it.
 *
 * A room of players falling back to the API at once (R2 unreachable) would
 * spend the day's function requests within hours, so a player's fallback asks
 * every half minute, not every poll. One look runs at a time, and failed looks
 * wait longer each time, up to five minutes. A page whose first load failed
 * keeps trying on the same schedule.
 */

import {
  decksEnabled,
  decksVisible,
  type PublishedView,
  type TournamentView,
  type Viewer
} from '../../../shared/tournament/view';
import { hasStarted, livePods } from '../../../shared/tournament/rounds';
import { liveFailure } from './liveData';
import { podProgress } from './present';

export const POLL_MS = 10_000;
/** The big screen's poll: it is what the room reads, and one per venue. The console's Pairings matches it. */
export const SCREEN_POLL_MS = 4_000;
/** How often a page waiting on pairings reads the published file between its looks (see withGlances). */
export const GLANCE_MS = 1_000;
/** The console's poll on Pairings with no table open, and on any other tab. */
const CONSOLE_IDLE_MS = 15_000;
const CONSOLE_AWAY_MS = 30_000;

/**
 * How long the console waits between looks. On Pairings while tables are
 * open a player's report reaches staff as fast as the big screen hears of
 * it; elsewhere, less often, since other staff's changes are all it waits for.
 */
export const consoleEvery = (pairings: boolean, openTables: boolean): number =>
  pairings ? (openTables ? SCREEN_POLL_MS : CONSOLE_IDLE_MS) : CONSOLE_AWAY_MS;
/** How often a player's page asks the API while the published file cannot be read. */
export const FALLBACK_MS = 30_000;
/** The same after an ask that got no answer, which may still have reached the server. */
export const UNANSWERED_MS = 15_000;
const MAX_WAIT_MS = 5 * 60_000;

/** The wait before the next look, after `failures` failed looks in a row, for a page that looks every `every` ms. */
export function pollDelay(failures: number, every = POLL_MS): number {
  return Math.min(MAX_WAIT_MS, every * 2 ** failures);
}

/** Whether `error` is an ask that never got an answer, which cost the server nothing. */
export const unanswered = (error: unknown): boolean => liveFailure(error) === 'network';

/**
 * Whether the next look keeps its pace after `error`. One the server answered
 * waits longer each time; one it never did does not, so the page finds the
 * event soon after the signal is back. A phone that knows it is offline waits
 * too, to spare its battery: it looks the moment it is online (lookOnReturn).
 */
export const keepsPace = (error: unknown): boolean => unanswered(error) && navigator.onLine !== false;

/** How long a page's first read of the published file goes unanswered before the API is asked as well. */
const HEDGE_MS = 5_000;

/** How long a look on a connection that may be dead waits on the file before the API is asked as well. */
export const WARY_MS = 3_000;

export const after = (ms: number) =>
  new Promise<null>(resolve => {
    setTimeout(() => resolve(null), ms);
  });

/** Who reads the published file: nobody the event knows. */
const NOBODY: Viewer = { role: null, me: null, via: null, signedIn: false };

/**
 * The event as a page first shows it: the published file, which is read from
 * the edge and costs the functions nothing, and the API only when the file
 * cannot be read, or is slow to answer. Then the first of the two to arrive
 * is shown: on a weak signal, giving the file up would only start over. A
 * room opening the page at once asks the functions for nothing; a signed-in
 * viewer's page asks the API afterwards for who they are. The edge can be
 * behind the version this device has `seen`, so then the API says which stands.
 */
export async function firstView(
  source: {
    published: () => Promise<PublishedView | null>;
    api: () => Promise<TournamentView>;
  },
  seen = 0
): Promise<TournamentView> {
  const file = source.published().then(
    published => published && { ...published, viewer: NOBODY },
    () => null
  );
  const api = Promise.race([file, after(HEDGE_MS)]).then(view => view ?? source.api());
  const first = await Promise.any([file.then(view => view ?? api), api]).catch(() => api);
  return first.version < seen ? source.api() : first;
}

/** How long the page waits on its first read before showing the copy this device kept (see eventCopies.ts). */
const HEAD_START_MS = 500;
const ROUNDS_HEAD_START_MS = 4_000;
/** A copy heard this recently is no older than what an open page can show between looks. */
const RECENT_MS = 60_000;

/**
 * Whether the tables a kept copy names may be a past round's, so it stands in
 * only for a read that is very late. They hardly can be if it is recent and
 * every pod was playing: TOM's events never say so (see awaitingPairings in
 * eventView.ts).
 */
const mayBePast = (kept: TournamentView, age: number) =>
  hasStarted(kept.tournament) &&
  !kept.settings.finished &&
  (age >= RECENT_MS ||
    kept.mode === 'tom' ||
    !livePods(kept.tournament).every(pod => podProgress(pod, kept.pending).open > 0));

/**
 * The event's first copy: the read's, unless it is late and this device kept
 * one, which then shows, marked as behind, until the read lands. A kept copy
 * with rounds under way waits far longer, past any read that is merely slow:
 * a player opens the page to find their next table, and the copy they kept
 * names the last one, unless they looked a moment ago and tables were still
 * playing. `age` is how long ago the copy was heard from the event. A read
 * that fails sooner, or brings an older copy, gives way to the kept one at
 * once, unless the event is gone.
 */
export async function firstCopy(
  read: Promise<TournamentView>,
  kept: TournamentView | null,
  age: number,
  gone: (error: unknown) => boolean
): Promise<TournamentView> {
  if (!kept) {
    return read;
  }
  const late = after(mayBePast(kept, age) ? ROUNDS_HEAD_START_MS : HEAD_START_MS).then(() => kept);
  return Promise.race([read, late]).then(
    first => (first.version < kept.version ? kept : first),
    (error: unknown) => {
      if (gone(error)) {
        throw error;
      }
      return kept;
    }
  );
}

/** Whether the viewer's copy holds what the published file does not: decks staff see before the public does. */
export function seesMoreThanPublished(view: TournamentView): boolean {
  return view.viewer.role !== null && decksEnabled(view.settings) && !decksVisible(view);
}

export interface Polls {
  /**
   * Looks again now, forgetting past failures. Asked during a look, the next
   * one follows it at once, since the look under way may have read too early.
   */
  soon: () => void;
  /** Looks again now, beside any look under way, whose connection may have died while the page was away; done with it. */
  now: () => Promise<void>;
  stop: () => void;
}

/**
 * Runs `poll` one look at a time, waiting `pollDelay(failures, every)`
 * between looks, `every` read again before each wait when it is a function.
 * A hidden page skips its look but keeps the schedule. Nothing is scheduled
 * once stopped, even by a look that was under way.
 */
export function schedulePolls(
  poll: () => Promise<boolean>,
  hidden: () => boolean,
  every: number | (() => number) = POLL_MS
): Polls {
  const interval = () => (typeof every === 'function' ? every() : every);
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let turn = 0;
  let running = false;
  let again = false;
  let stopped = false;

  function wait(ms: number) {
    clearTimeout(timer);
    timer = setTimeout(() => void look(), ms);
  }

  async function look() {
    turn += 1;
    const mine = turn;
    running = true;
    if (!hidden()) {
      const ok = await poll().catch(() => false);
      if (mine !== turn) {
        return;
      }
      failures = ok ? 0 : failures + 1;
    }
    running = false;
    if (!stopped) {
      wait(again ? 0 : pollDelay(failures, interval()));
    }
    again = false;
  }

  wait(pollDelay(0, interval()));
  return {
    soon: () => {
      failures = 0;
      if (running) {
        again = true;
      } else if (!stopped) {
        wait(0);
      }
    },
    now: async () => {
      failures = 0;
      clearTimeout(timer);
      if (!stopped) {
        await look();
      }
    },
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    }
  };
}

/** Looks again the moment the page is back in view or back online, without waiting out the schedule; returns the undo. */
export function lookOnReturn(polls: Pick<Polls, 'now'>): () => void {
  const soon = () => void polls.now();
  const shown = () => {
    if (!document.hidden) {
      void polls.now();
    }
  };
  window.addEventListener('online', soon);
  document.addEventListener('visibilitychange', shown);
  return () => {
    window.removeEventListener('online', soon);
    document.removeEventListener('visibilitychange', shown);
  };
}

/**
 * Asks `ask` when the page is back in view, at most once every `every` ms;
 * returns the undo. Who the viewer is can change with no change to the
 * event, as when their account claims the player on another device or staff
 * release it, so no poll hears of it: this is when the page catches up.
 */
export function askOnReturn(ask: () => void, now: () => number, every = FALLBACK_MS): () => void {
  let askedAt = Number.NEGATIVE_INFINITY;
  const shown = () => {
    if (!document.hidden && now() - askedAt >= every) {
      askedAt = now();
      ask();
    }
  };
  document.addEventListener('visibilitychange', shown);
  return () => document.removeEventListener('visibilitychange', shown);
}
