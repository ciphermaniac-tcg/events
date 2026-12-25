/**
 * The event as its public page holds it: the first copy it shows, the copies
 * the polls and the player's own actions bring, whose they are, and how fresh
 * the page is.
 */

import { createEffect, createMemo, createResource, createSignal, on, onCleanup, onMount } from 'solid-js';
import { hasStarted, livePods } from '../../../shared/tournament/rounds';
import type { PublishedView, TournamentView } from '../../../shared/tournament/view';
import { latestValue } from '../../lib/resource';
import { ApiError, fetchPublished, fetchView, readPublished } from '../../lib/tournament/api';
import { onChange } from '../../lib/tournament/changes';
import { dropEventCopy, keepEventCopy, readEventCopy } from '../../lib/tournament/eventCopies';
import { EMPTY_LIVE_DATA, type LiveData, liveFailure } from '../../lib/tournament/liveData';
import { podProgress } from '../../lib/tournament/present';
import { shared } from '../../lib/tournament/share';
import {
  askOnReturn,
  firstCopy,
  firstView,
  GLANCE_MS,
  keepsPace,
  lookOnReturn,
  schedulePolls,
  SCREEN_POLL_MS,
  seesMoreThanPublished,
  unanswered
} from '../../lib/tournament/viewPoll';
import { createViewPoll, withGlances } from './eventPoll';

/** No event has this code: asking again will not find one. */
export const missing = (error: unknown): error is ApiError => error instanceof ApiError && error.status === 404;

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
  /** The newest version another tab of this browser announced: an answer asked before it, and older, confirms nothing. */
  let announced = 0;
  return {
    freshness,
    announced: () => announced,
    announce: (version: number) => {
      announced = Math.max(announced, version);
    },
    /**
     * The event answered with `version`, asked when `known` was the newest announced: with nothing
     * newer to give by then, it has the last word. A first copy it cannot confirm stands as a kept one.
     */
    checked: (version: number, known = 0) => {
      const now = Date.now();
      if (Math.max(version, known) >= announced) {
        setFreshness({ checkedAt: now, failure: null });
      } else if (freshness().checkedAt === null) {
        setFreshness({ checkedAt: now, failure: null, kept: now });
      }
    },
    failed: (error: unknown) => setFreshness(data => ({ ...data, failure: liveFailure(error) })),
    /** The page shows the copy this device kept, last heard from the event at `savedAt`. */
    kept: (savedAt: number) => setFreshness({ checkedAt: savedAt, failure: null, kept: Date.now() }),
    /** Back in view, the page waits for the look it starts before calling itself behind. */
    shown: () => setFreshness(data => (data.kept ? data : { ...data, shownAt: Date.now() }))
  };
}

type Freshness = ReturnType<typeof createFreshness>;

/** Keeps the copy shown, as last heard from the event, for the next load; never what only staff may see. */
function createKeeper(view: () => TournamentView | undefined, freshness: () => LiveData, staffVersion: () => number) {
  function keep() {
    const shown = view();
    const { checkedAt, kept } = freshness();
    if (shown && checkedAt && !kept && shown.version > staffVersion()) {
      keepEventCopy(shown, checkedAt);
    }
  }
  // Kept once a version, not on every look that finds nothing new (and as the page is hidden, see createView).
  const version = createMemo(() => {
    const shown = freshness().kept ? undefined : view();
    return shown && `${shown.version}:${shown.viewer.role}`;
  });
  createEffect(on(version, keep));
  return keep;
}

/**
 * Asks the API who the viewer is: polls only ask when the event changes, and
 * who the viewer is can change without it (their own action, another of their
 * devices, staff).
 */
function createViewerCheck(view: () => TournamentView | undefined, ready: () => boolean, ask: () => Promise<void>) {
  let asked = '';
  const whoAmI = () => {
    ask().catch((error: unknown) => {
      asked = unanswered(error) ? '' : asked;
    });
  };
  // The published file knows nobody. A signed-in viewer's copy comes from the API: staff see
  // decks before the public does, and an account's Player ID marks its player.
  createEffect(() => {
    const shown = view();
    // Asked once an event, and again once the signal is back if no answer came: one that still knows nobody stands.
    if (ready() && shown && !shown.viewer.signedIn && asked !== shown.code) {
      asked = shown.code;
      whoAmI();
    }
  });
  return whoAmI;
}

/** The page's reads of the API, and what they say of who is looking. */
function createApiReads(code: () => string, held: () => TournamentView | undefined) {
  // Moved on by every read of who the viewer is, and by their own undo (see fromApi).
  let generation = 0;
  /** The newest version the API gave staff: a copy no newer can show decks the public does not see yet. */
  let staffVersion = -1;
  let closed = false;
  onCleanup(() => {
    closed = true;
  });
  /**
   * The API's copy, or null when nothing is newer than `since`. What it says
   * of the viewer counts only if nothing since it was asked knows better: a
   * later read of who they are, or their own undo. Its event counts either way.
   */
  async function fromApi(since?: number): Promise<TournamentView | null> {
    if (closed) {
      throw new Error('Closed');
    }
    const asked = generation;
    const next = await fetchView(code(), since);
    if (next?.viewer.role) {
      staffVersion = Math.max(staffVersion, next.version);
    }
    const shown = held();
    return next && shown && asked !== generation ? { ...next, viewer: shown.viewer } : next;
  }
  return {
    fromApi,
    /** Has the answers still on their way say nothing of the viewer. */
    outdate: () => {
      generation += 1;
    },
    staffVersion: () => staffVersion,
    closed: () => closed
  };
}

/** The copies the page holds, and who the viewer is; see createView for how it keeps up. */
function createCopies(code: () => string, signedIn: () => boolean, fresh: Freshness) {
  const { freshness, checked, failed } = fresh;
  const { fromApi, outdate, staffVersion, closed } = createApiReads(code, () => held());
  /** How many first reads are still out: a retry can start one of its own. */
  let loading = 0;
  const loaded = () => {
    loading -= 1;
  };
  const wholeFromApi = () => fromApi().then(next => next as TournamentView);
  /** The event's first copy (see firstCopy): a kept one shows as behind, its clocks stopped, until the event answers. */
  async function load(c: string, { refetching }: { refetching: unknown }): Promise<TournamentView> {
    if (missing(refetching)) {
      throw refetching;
    }
    const now = Date.now();
    const kept = readEventCopy(c, now);
    const read = firstView({ published: () => fetchPublished(c), api: wholeFromApi }, kept?.view.version);
    loading += 1;
    void read.then(loaded, loaded);
    const first = await firstCopy(read, kept && kept.view, now - (kept?.savedAt ?? 0), missing).catch(
      (error: unknown) => {
        failed(error);
        throw error;
      }
    );
    if (first !== kept?.view) {
      checked(first.version);
      return first;
    }
    fresh.kept(kept.savedAt);
    // The read still lands, once the page holds the kept copy it lands on. The file knows nobody,
    // and by then the page may know who is looking, and hold what only they see.
    setTimeout(
      () =>
        void read.then(next => (next.viewer.signedIn ? land(next) : next.version > staffVersion() && take(next)), fail)
    );
    return first;
  }
  const [view, { mutate, refetch }] = createResource(code, load);
  const held = () => latestValue(view);
  const keep = createKeeper(held, freshness, staffVersion);
  /**
   * Takes a copy no older than the one shown, of the same event: answers can
   * land out of order. An older one still says who the viewer is, which the
   * copy shown may not know yet.
   */
  function accept(next: TournamentView) {
    const current = held();
    if (!current || (current.code === next.code && next.version >= current.version)) {
      mutate(shared(current, next));
    } else if (current.code === next.code && !sameViewer(current.viewer, next.viewer)) {
      mutate({ ...current, viewer: next.viewer });
    }
  }
  /** Takes the event's own answer: the page is up to date with it, unless it is older. */
  function land(next: TournamentView) {
    accept(next);
    if (next.version === held()?.version) {
      checked(next.version);
    }
  }
  /** A read failed. An event that is gone takes the copy this device kept with it. */
  function fail(error: unknown) {
    if (closed()) {
      return;
    }
    if (freshness().kept && missing(error)) {
      // Told, not asked again: the edge may still have its file.
      dropEventCopy(code());
      void refetch(error);
    } else {
      failed(error);
    }
  }
  const whoAmI = createViewerCheck(
    held,
    () => signedIn() && !freshness().failure,
    () => {
      // The answer outdates every read asked before it.
      outdate();
      return wholeFromApi().then(land);
    }
  );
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
    const current = held();
    if (current) {
      land({ ...published, viewer: current.viewer });
    }
  }
  /** The account is no longer a player here, as its own undo just made it: no need to ask the API. */
  function unlinked() {
    outdate();
    const current = held();
    if (current) {
      const { role, signedIn: known } = current.viewer;
      mutate({ ...current, viewer: { role, me: null, via: null, signedIn: known } });
    }
  }
  return { view, loading: () => loading > 0, fromApi, accept, whoAmI, reload, take, unlinked, keep, fail };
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
    const ownCopy = (shown: TournamentView) => options.decks && seesMoreThanPublished(shown);
    const poll = createViewPoll({
      current: () => latestValue(view),
      ownCopy,
      announced: fresh.announced,
      reload,
      published: () => fetchPublished(code()),
      api: copies.fromApi,
      apply: copies.accept,
      now: Date.now,
      checked: fresh.checked,
      failed: copies.fail
    });
    // While the room waits on the next round's pairings, look as often as the big screen does. Only at the
    // published file, which costs the functions nothing: a copy of the viewer's own keeps its pace.
    const quick = (shown = latestValue(view)) => shown != null && awaitingPairings(shown) && !ownCopy(shown);
    const { look, glance } = withGlances(poll, signal => readPublished(code(), { cache: 'no-cache', signal }));
    const polls = schedulePolls(
      look,
      () => document.hidden,
      () => (quick() ? SCREEN_POLL_MS : options.every)
    );
    // Between those looks, the file alone every second, so pairings show as they go up: at a TOM event through
    // the round too, as above. Nobody is about to pair an event left alone for two hours, so a page left on one rests.
    const due = (shown = latestValue(view)) => quick(shown) && Date.now() - shown!.updatedAt < 2 * 60 * 60_000;
    // None while the first read is out behind a kept copy: it turns to the API if it is slowed.
    const glances = schedulePolls(glance, () => document.hidden || copies.loading() || !due(), GLANCE_MS);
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
      if (document.hidden) {
        // The phone may drop the page from here on: the copy it reopens with says when this was.
        copies.keep();
      } else {
        fresh.shown();
      }
    };
    document.addEventListener('visibilitychange', shown);
    const unsubscribe = onChange(code(), version => {
      if (version > (latestValue(view)?.version ?? 0)) {
        fresh.announce(version);
        polls.soon();
      }
    });
    onCleanup(() => {
      polls.stop();
      glances.stop();
      unsubscribe();
      forget();
      forgetViewer();
      document.removeEventListener('visibilitychange', shown);
    });
  });
  const { take, unlinked } = copies;
  return { view, take, whoAmI, unlinked, freshness: fresh.freshness, retry: () => retry() };
}
