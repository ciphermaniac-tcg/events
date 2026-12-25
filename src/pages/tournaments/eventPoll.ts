/**
 * How an event's page looks at its event between loads: at the published
 * file, and at the API where the file cannot answer. What decides when it
 * looks is viewPoll.ts, which the console uses too.
 */

import type { PublishedView, TournamentView } from '../../../shared/tournament/view';
import { after, FALLBACK_MS, keepsPace, unanswered, UNANSWERED_MS, WARY_MS } from '../../lib/tournament/viewPoll';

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
  /** The event confirmed this version, asked when `known` was the newest announced. */
  checked?: (version: number, known?: number) => void;
  failed?: (error: unknown) => void;
}

interface ViewPoll {
  (): Promise<boolean>;
  /** Takes a copy read some other way, if it is newer. */
  take: (published: PublishedView | null) => void;
  /** Whether the connection may be dead: the last look failed, or the page was away. */
  doubtful: () => boolean;
  retry: () => void;
  wary: () => void;
}

/** One look at the event: false when it failed and the next should wait longer. */
export function createViewPoll(source: ViewSource): ViewPoll {
  /** When the API was last asked, and how long that holds back the next ask. */
  let askedAt = 0;
  let hold = 0;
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
  /** Counts the looks: a later one can start beside one still waiting. */
  let turn = 0;
  const standing = () => `${file} ${source.current()?.version}`;

  /** The event answered with `version`: a good check, unless that is older than the page. */
  function heard(version: number, known?: number) {
    if (version === source.current()?.version) {
      settled = standing();
      source.checked?.(version, known);
    }
  }

  /** Asks the API: each time when `due`, else at most every half minute, or quarter when it did not answer. */
  async function askApi(current: TournamentView, due: boolean, since = current.version): Promise<boolean> {
    if (!due && source.now() - askedAt < hold) {
      return true;
    }
    askedAt = source.now();
    hold = UNANSWERED_MS;
    const mine = turn;
    const known = source.announced();
    try {
      const next = await source.api(since);
      hold = FALLBACK_MS;
      if (next && mine === turn) {
        fromApi = next.version;
        source.apply(next);
      } else {
        take(next);
      }
      heard((next ?? current).version, known);
      return true;
    } catch (error) {
      hold = unanswered(error) ? hold : FALLBACK_MS;
      // A look replaced by a later one has no say in how the page stands.
      if (mine === turn) {
        source.failed?.(error);
      }
      return keepsPace(error);
    }
  }

  /** Takes a copy if it is newer, with the viewer as known now: that may have been learned as it was read. */
  function take(published: PublishedView | null) {
    const held = source.current();
    if (held && published && published.version > held.version) {
      source.apply({ ...published, viewer: held.viewer });
      source.checked?.(published.version);
    }
  }

  /** Reads the file, taken whenever it lands, though the page may have stopped waiting for it. */
  function readFile(): Promise<PublishedView | null> {
    const read = source.published().catch(() => null);
    void read.then(take);
    return wary ? Promise.race([read, after(WARY_MS)]) : read;
  }

  const look = async () => {
    turn += 1;
    const mine = turn;
    const current = source.current();
    if (!current) {
      return source.reload();
    }
    if (source.ownCopy(current)) {
      // The viewer's own copy, whole unless the one held came from the API.
      return askApi(current, true, current.version === fromApi ? fromApi : 0);
    }
    const published = await readFile();
    // Replaced by a later look as it waited, it has nothing left to say.
    if (mine !== turn) {
      return true;
    }
    wary = !published;
    if (!published) {
      return askApi(current, false);
    }
    file = published.version;
    const page = Math.max(file, current.version);
    // The console's word arrives before its publish does; the API has the change already. Until
    // the page holds what was announced, only the API's answer counts as a good check.
    if (page < source.announced()) {
      return askApi(current, true);
    }
    // A file older than the page says nothing of it. The edge is usually seconds behind, so the next look
    // settles it; one still behind may stay so, since not every staff change is published, so the API is asked.
    const again = behind;
    behind = file < page && settled !== standing();
    if (behind) {
      return again ? askApi(current, false) : true;
    }
    heard(page);
    return true;
  };
  return Object.assign(look, {
    take,
    doubtful: () => wary,
    retry: () => {
      wary = true;
      hold = 0;
    },
    wary: () => {
      wary = true;
      // One sent a moment ago still counts, so a phone that flickers awake does not ask each time.
      hold = hold === FALLBACK_MS ? hold : Math.min(hold, WARY_MS);
    }
  });
}

/**
 * The looks, and a `glance` between them that reads the published file alone
 * and never asks the API. Nor does it make a look ask: a look that is slow on
 * a doubtful connection does, so the two never share the link. A glance waits
 * while a look runs or the connection is doubtful, and a look that starts
 * lets go of the glance under way.
 */
export function withGlances(poll: ViewPoll, read: (signal: AbortSignal) => Promise<PublishedView | null>) {
  let looks = 0;
  let glancing = new AbortController();
  return {
    look: async () => {
      glancing.abort();
      looks += 1;
      try {
        return await poll();
      } finally {
        looks -= 1;
      }
    },
    glance: async () => {
      if (looks > 0 || poll.doubtful()) {
        return true;
      }
      glancing = new AbortController();
      const { signal } = glancing;
      const published = await read(signal).catch(() => null);
      if (signal.aborted) {
        return true;
      }
      poll.take(published);
      return published !== null;
    }
  };
}
