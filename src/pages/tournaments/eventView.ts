/**
 * The event as its public page holds it: the first copy it shows, the copies
 * the polls and the player's own actions bring, whose they are, and how fresh
 * the page is.
 */

import { createEffect, createResource, createSignal, onCleanup, onMount } from 'solid-js';
import { hasStarted, livePods } from '../../../shared/tournament/rounds';
import type { PublishedView, TournamentView } from '../../../shared/tournament/view';
import { latestValue } from '../../lib/resource';
import { ApiError, fetchPublished, fetchView } from '../../lib/tournament/api';
import { onChange } from '../../lib/tournament/changes';
import { keepEventCopy, readEventCopy } from '../../lib/tournament/eventCopies';
import { EMPTY_LIVE_DATA, type LiveData, liveFailure } from '../../lib/tournament/liveData';
import { podProgress } from '../../lib/tournament/present';
import { shared } from '../../lib/tournament/share';
import {
  askOnReturn,
  createViewPoll,
  firstView,
  keepsPace,
  lookOnReturn,
  schedulePolls,
  SCREEN_POLL_MS,
  seesMoreThanPublished,
  unanswered
} from '../../lib/tournament/viewPoll';

/** No event has this code: asking again will not find one. */
export const missing = (error: unknown) => error instanceof ApiError && error.status === 404;

/**
 * Whether the room waits on pairings: the event is under way and no table is
 * still playing. TOM saves the last results only as it pairs the next round,
 * so its events wait for as long as they run, Round 1 included.
 */
const awaitingPairings = (shown: TournamentView) =>
  !shown.settings.finished &&
  (shown.mode === 'tom' ||
    (hasStarted(shown.tournament) &&
      !livePods(shown.tournament).some(pod => podProgress(pod, shown.pending).open > 0)));

const sameViewer = (a: TournamentView['viewer'], b: TournamentView['viewer']) =>
  a.role === b.role && a.me === b.me && a.via === b.via && a.signedIn === b.signedIn;

/** How fresh the page's copy is, as its reads report. */
function createFreshness() {
  const [freshness, setFreshness] = createSignal<LiveData>(EMPTY_LIVE_DATA);
  return {
    freshness,
    checked: () => setFreshness({ checkedAt: Date.now(), failure: null }),
    failed: (error: unknown) => setFreshness(data => ({ ...data, failure: liveFailure(error) })),
    /** The page shows the copy this device kept, last heard from the event at `savedAt`. */
    kept: (savedAt: number) => setFreshness({ checkedAt: savedAt, failure: null, kept: true }),
    /** Back in view, the page waits for the look it starts before calling itself behind. */
    shown: () => setFreshness(data => ({ ...data, shownAt: Date.now() }))
  };
}

type Freshness = ReturnType<typeof createFreshness>;

/** The copies the page holds, and who the viewer is; see createView for how it keeps up. */
function createCopies(code: () => string, signedIn: () => boolean, fresh: Freshness) {
  const { freshness, checked, failed } = fresh;
  // Moved on by every read of who the viewer is, and by their own undo (see fromApi).
  let generation = 0;
  /**
   * The API's copy, or null when nothing is newer than `since`. What it says
   * of the viewer counts only if nothing since it was asked knows better: a
   * later read of who they are, or their own undo. Its event counts either way.
   */
  async function fromApi(since?: number): Promise<TournamentView | null> {
    const asked = generation;
    const next = await fetchView(code(), since);
    const shown = latestValue(view);
    return next && shown && asked !== generation ? { ...next, viewer: shown.viewer } : next;
  }
  const wholeFromApi = () => fromApi().then(next => next as TournamentView);
  /** The event's first copy; with no signal, or no answer the page can use, the one this device last saw. */
  async function load(c: string): Promise<TournamentView> {
    try {
      const next = await firstView({ published: () => fetchPublished(c), api: wholeFromApi });
      checked();
      return next;
    } catch (error) {
      const kept = missing(error) ? null : readEventCopy(c, Date.now());
      if (kept) {
        // Shown as behind, its clocks stopped, until a look finds the event.
        fresh.kept(kept.savedAt);
        return kept.view;
      }
      failed(error);
      throw error;
    }
  }
  const [view, { mutate, refetch }] = createResource(code, load);
  // Each copy taken is kept for the next load without a signal; an older one never goes back over a newer.
  // Written once a version, not on every look that finds nothing new.
  let keptVersion = '';
  createEffect(() => {
    const shown = latestValue(view);
    const version = shown ? `${shown.code}:${shown.version}:${shown.viewer.role}` : '';
    if (shown && !freshness().failure && !freshness().kept && version !== keptVersion) {
      keptVersion = version;
      keepEventCopy(shown, Date.now());
    }
  });
  /**
   * Takes a copy no older than the one shown, of the same event: answers can
   * land out of order. An older one still says who the viewer is, which the
   * copy shown may not know yet.
   */
  function accept(next: TournamentView) {
    const current = latestValue(view);
    if (!current || (current.code === next.code && next.version >= current.version)) {
      mutate(shared(current, next));
    } else if (current.code === next.code && !sameViewer(current.viewer, next.viewer)) {
      mutate({ ...current, viewer: next.viewer });
    }
  }
  /** Takes the event's own answer: the page is up to date with it. */
  function land(next: TournamentView) {
    accept(next);
    checked();
  }
  let asked = '';
  /**
   * Asks the API who the viewer is: polls only ask when the event changes, and
   * who the viewer is can change without it (their own action, another of
   * their devices, staff). The answer outdates every read asked before it.
   */
  function whoAmI() {
    generation += 1;
    wholeFromApi().then(land, (error: unknown) => {
      asked = unanswered(error) ? '' : asked;
    });
  }
  // The published file knows nobody. A signed-in viewer's copy comes from the API: staff see
  // decks before the public does, and an account's Player ID marks its player.
  createEffect(() => {
    const shown = latestValue(view);
    // Asked once an event, and again once the signal is back if no answer came: one that still knows nobody stands.
    if (signedIn() && !freshness().failure && shown && !shown.viewer.signedIn && asked !== shown.code) {
      asked = shown.code;
      whoAmI();
    }
  });
  /** Loads the event again after its first load failed; whether the next try keeps its pace. */
  async function reload(): Promise<boolean> {
    if (missing(view.error)) {
      return false;
    }
    if (view.error) {
      await refetch();
    }
    return !view.error || keepsPace(view.error);
  }
  /** Takes a fresher copy handed over by an action, such as a player's report. */
  function take(published: PublishedView) {
    const current = latestValue(view);
    if (current) {
      land({ ...published, viewer: current.viewer });
    }
  }
  /** The account is no longer a player here, as its own undo just made it: no need to ask the API. */
  function unlinked() {
    generation += 1;
    const current = latestValue(view);
    if (current) {
      const { role, signedIn: known } = current.viewer;
      mutate({ ...current, viewer: { role, me: null, via: null, signedIn: known } });
    }
  }
  return { view, fromApi, accept, whoAmI, reload, take, unlinked };
}

/**
 * The event, polled while the tab is visible (see lib/tournament/viewPoll.ts),
 * every `every` ms; a poll that finds nothing new costs one tiny request. It
 * also looks the moment the tab is shown again, and when the console in
 * another tab of this browser changes the event. `decks` is whether the page
 * shows decks, the only thing staff see that the published file does not.
 */
export function createView(code: () => string, signedIn: () => boolean, options: { every: number; decks: boolean }) {
  const fresh = createFreshness();
  const copies = createCopies(code, signedIn, fresh);
  const { view, whoAmI, reload } = copies;
  let retry: () => Promise<unknown> = reload;
  onMount(() => {
    let announced = 0;
    const ownCopy = (shown: TournamentView) => options.decks && seesMoreThanPublished(shown);
    const poll = createViewPoll({
      current: () => latestValue(view),
      ownCopy,
      announced: () => announced,
      reload,
      published: () => fetchPublished(code()),
      api: copies.fromApi,
      apply: copies.accept,
      now: Date.now,
      checked: fresh.checked,
      failed: fresh.failed
    });
    // While the room waits on the next round's pairings, look as often as the big screen does. Only at the
    // published file, which costs the functions nothing: a copy of the viewer's own keeps its pace.
    const quick = (shown = latestValue(view)) => shown != null && awaitingPairings(shown) && !ownCopy(shown);
    const polls = schedulePolls(
      poll,
      () => document.hidden,
      () => (quick() ? SCREEN_POLL_MS : options.every)
    );
    retry = () => {
      poll.retry();
      return polls.now();
    };
    const forget = lookOnReturn({
      now: () => {
        poll.wary();
        return polls.now();
      }
    });
    // Back in view, a signed-in viewer catches up on a Claim made or released elsewhere.
    const forgetViewer = askOnReturn(() => {
      if (signedIn()) {
        whoAmI();
      }
    }, Date.now);
    const shown = () => {
      if (!document.hidden) {
        fresh.shown();
      }
    };
    document.addEventListener('visibilitychange', shown);
    const unsubscribe = onChange(code(), version => {
      if (version > (latestValue(view)?.version ?? 0)) {
        announced = Math.max(announced, version);
        polls.soon();
      }
    });
    onCleanup(() => {
      polls.stop();
      unsubscribe();
      forget();
      forgetViewer();
      document.removeEventListener('visibilitychange', shown);
    });
  });
  const { take, unlinked } = copies;
  return { view, take, whoAmI, unlinked, freshness: fresh.freshness, retry: () => retry() };
}
