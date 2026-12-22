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
import { liveFailure } from './liveData';

export const POLL_MS = 10_000;
/** The big screen's poll: it is what the room reads, and one per venue. The console's Pairings matches it. */
export const SCREEN_POLL_MS = 4_000;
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
const WARY_MS = 3_000;

const after = (ms: number) =>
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
 * viewer's page asks the API afterwards for who they are.
 */
export async function firstView(source: {
  published: () => Promise<PublishedView | null>;
  api: () => Promise<TournamentView>;
}): Promise<TournamentView> {
  const file = source.published().then(
    published => published && { ...published, viewer: NOBODY },
    () => null
  );
  const api = Promise.race([file, after(HEDGE_MS)]).then(view => view ?? source.api());
  return Promise.any([file.then(view => view ?? api), api]).catch(() => api);
}

/** Whether the viewer's copy holds what the published file does not: decks staff see before the public does. */
export function seesMoreThanPublished(view: TournamentView): boolean {
  return view.viewer.role !== null && decksEnabled(view.settings) && !decksVisible(view);
}

export interface ViewSource {
  current: () => TournamentView | undefined;
  /** Whether this page shows the viewer something the published file lacks, so only the API will do. */
  ownCopy: (view: TournamentView) => boolean;
  /** The newest version another tab of this browser announced (see changes.ts); 0 for none. */
  announced: () => number;
  /** Loads the page again when its first load failed; whether the page has its event now. */
  reload: () => Promise<boolean>;
  published: () => Promise<PublishedView | null>;
  /** The view if it changed since `since`, or null; the whole view for 0. */
  api: (since: number) => Promise<TournamentView | null>;
  apply: (view: TournamentView) => void;
  now: () => number;
  checked?: () => void;
  failed?: (error: unknown) => void;
}

/** One look at the event: false when it failed and the next should wait longer. */
export function createViewPoll(source: ViewSource): (() => Promise<boolean>) & { retry: () => void; wary: () => void } {
  /** When the API last answered: an ask that never arrived cost it nothing, so it holds back no other. */
  let answeredAt = Number.NEGATIVE_INFINITY;
  /** The version of the last copy the API gave; a copy from anywhere else lacks what only the API has. */
  let fromApi = -1;
  /** The version the file last had, and whether it was then older than the page. */
  let file = -1;
  let behind = false;
  /** The file and page versions as the API last answered: with nothing newer to give, that file may stay behind. */
  let settled = '';
  /**
   * The last look failed, or the page was away: a connection that died with
   * the signal stays silent for ten seconds or more after it returns, while
   * the API's, being another, can answer. A link that is only slow never
   * gets here, so a slow room does not turn to the API.
   */
  let wary = false;
  const standing = () => `${file} ${source.current()?.version}`;

  /**
   * Asks the API: each time when `due`, otherwise no more than every half
   * minute. `own` asks for the viewer's own copy, whole unless the one held
   * came from the API.
   */
  async function askApi(current: TournamentView, due: boolean, own = false): Promise<boolean> {
    if (!due && source.now() - answeredAt < FALLBACK_MS) {
      return true;
    }
    try {
      const next = await source.api(own && current.version !== fromApi ? 0 : current.version);
      answeredAt = source.now();
      if (next) {
        fromApi = next.version;
        source.apply(next);
      }
      settled = standing();
      source.checked?.();
      return true;
    } catch (error) {
      source.failed?.(error);
      if (!unanswered(error)) {
        answeredAt = source.now();
      }
      return keepsPace(error);
    }
  }

  /** Takes the file's copy if it is newer, with the viewer as known now: that may have been learned as it was read. */
  function take(published: PublishedView) {
    const held = source.current();
    if (held && published.version > held.version) {
      source.apply({ ...published, viewer: held.viewer });
    }
  }

  const look = async () => {
    const current = source.current();
    if (!current) {
      return source.reload();
    }
    if (source.ownCopy(current)) {
      return askApi(current, true, true);
    }
    const read = source.published().catch(() => null);
    const published = await (wary ? Promise.race([read, after(WARY_MS)]) : read);
    wary = !published;
    if (!published) {
      void read.then(late => late && take(late));
      return askApi(current, false);
    }
    file = published.version;
    take(published);
    // The console's word arrives before its publish does; the API has the change already. Until
    // the page holds what was announced, only the API's answer counts as a good check.
    if (Math.max(file, current.version) < source.announced()) {
      return askApi(current, true);
    }
    // A file older than the page says nothing of it. The edge is usually seconds behind, so the next look
    // settles it; one still behind may stay so, since not every staff change is published, so the API is asked, once.
    const again = behind;
    behind = file < current.version && settled !== standing();
    if (behind) {
      return again ? askApi(current, true) : true;
    }
    source.checked?.();
    return true;
  };
  return Object.assign(look, {
    retry: () => {
      wary = true;
      answeredAt = Number.NEGATIVE_INFINITY;
    },
    wary: () => {
      wary = true;
    }
  });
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
