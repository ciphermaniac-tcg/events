/**
 * The public page's polling: everyone reads the published file and falls
 * back to the API only every half minute, staff ask the API only for decks
 * the public cannot see yet, a change the console announces is asked of the
 * API once, failed looks back off, and a page whose first load failed keeps
 * trying.
 */

import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import { ApiError } from '../../src/lib/tournament/api.ts';
import { DEFAULT_SETTINGS, type PublishedView, type TournamentView } from '../../shared/tournament/view.ts';
import {
  askOnReturn,
  consoleEvery,
  FALLBACK_MS,
  firstCopy,
  firstView,
  lookOnReturn,
  POLL_MS,
  pollDelay,
  schedulePolls,
  SCREEN_POLL_MS,
  seesMoreThanPublished
} from '../../src/lib/tournament/viewPoll.ts';
import { createViewPoll, type ViewSource, withGlances } from '../../src/pages/tournaments/eventPoll.ts';

const viewAt = (version: number, role: 'owner' | 'staff' | null = null) =>
  ({ version, viewer: { role, me: null, signedIn: role !== null } }) as unknown as TournamentView;

function source(overrides: Partial<ViewSource> & { shown?: TournamentView }) {
  let now = 0;
  let { shown } = overrides;
  const calls = { api: 0, published: 0, reload: 0 };
  const poll = createViewPoll({
    current: () => shown,
    reload: async () => {
      calls.reload += 1;
      return false;
    },
    apply: view => {
      shown = view;
    },
    now: () => now,
    ownCopy: view => view.viewer.role !== null,
    announced: () => 0,
    ...overrides,
    published: async () => {
      calls.published += 1;
      return overrides.published ? overrides.published() : null;
    },
    api: async since => {
      calls.api += 1;
      return overrides.api ? overrides.api(since) : null;
    }
  });
  return { poll, calls, shown: () => shown, tick: (ms: number) => (now += ms) };
}

test('a player takes a newer published copy and never asks the API while it can be read', async () => {
  const s = source({ shown: viewAt(3), published: async () => ({ version: 4 }) as PublishedView });
  assert.equal(await s.poll(), true);
  assert.equal(s.shown()?.version, 4);
  assert.equal(s.shown()?.viewer.role, null, 'the viewer is kept');
  assert.equal(s.calls.api, 0);
});

test('a glance takes a newer published copy, and one that finds none waits longer for the next', async () => {
  const s = source({ shown: viewAt(3) });
  const files = [{ version: 4 } as PublishedView, null];
  const { glance } = withGlances(s.poll, async () => files.shift() ?? null);
  assert.deepEqual([await glance(), s.shown()?.version], [true, 4]);
  assert.deepEqual([await glance(), s.shown()?.version], [false, 4]);
  assert.deepEqual(s.calls, { api: 0, published: 0, reload: 0 });
});

test('a glance never shares the link with a look: it waits for one, and one that starts lets go of it', async () => {
  let answer: (file: PublishedView) => void = () => {};
  const s = source({
    shown: viewAt(3),
    published: () =>
      new Promise(resolve => {
        answer = resolve;
      })
  });
  const read: { signal: AbortSignal; answer: (file: PublishedView) => void }[] = [];
  const { look, glance } = withGlances(
    s.poll,
    signal =>
      new Promise(resolve => {
        read.push({ signal, answer: resolve });
      })
  );
  const glanced = glance();
  const looked = look();
  assert.equal(read[0]!.signal.aborted, true);
  read[0]!.answer({ version: 4 } as PublishedView);
  assert.equal(await glanced, true, 'let go of, it did not fail');
  assert.equal(s.shown()?.version, 3);
  assert.equal(await glance(), true);
  assert.equal(read.length, 1, 'none while the look runs');
  answer({ version: 5 } as PublishedView);
  await looked;
  s.poll.wary();
  await glance();
  assert.equal(read.length, 1, 'none while the connection is doubtful');
});

test('a player whose published copy cannot be read asks the API every half minute, not every poll', async () => {
  const s = source({ shown: viewAt(3), published: () => Promise.reject(new Error('R2 down')) });
  for (let i = 0; i < 6; i += 1) {
    assert.equal(await s.poll(), true);
    s.tick(POLL_MS);
  }
  assert.equal(s.calls.api, Math.ceil((6 * POLL_MS) / FALLBACK_MS));
});

test('a page that shows staff their own copy asks the API on every poll and skips the published copy', async () => {
  const s = source({ shown: viewAt(3, 'staff'), api: async () => viewAt(5, 'staff') });
  await s.poll();
  await s.poll();
  assert.deepEqual([s.calls.api, s.calls.published], [2, 0]);
  assert.equal(s.shown()?.version, 5);
});

test('staff whose copy the published file holds read the file like anyone', async () => {
  const s = source({
    shown: viewAt(3, 'staff'),
    ownCopy: () => false,
    published: async () => ({ version: 4 }) as PublishedView
  });
  await s.poll();
  assert.deepEqual([s.calls.api, s.calls.published], [0, 1]);
  assert.equal(s.shown()?.viewer.role, 'staff', 'the viewer is kept');
});

test('staff see more than the file only while decks are theirs alone', () => {
  const staffWith = (deckVisibility: 'off' | 'after' | 'always', finished = false, started = true) =>
    ({
      viewer: { role: 'staff', me: null, signedIn: true },
      settings: { ...DEFAULT_SETTINGS, deckVisibility, finished },
      tournament: { pods: [], ...(started ? { startedAt: 1 } : {}) }
    }) as unknown as TournamentView;
  assert.equal(seesMoreThanPublished(staffWith('after')), true);
  assert.equal(seesMoreThanPublished(staffWith('after', true)), false, 'shown to all once the event ends');
  assert.equal(seesMoreThanPublished(staffWith('always')), false);
  assert.equal(seesMoreThanPublished(staffWith('always', false, false)), true, 'before round 1 pairs');
  assert.equal(seesMoreThanPublished(staffWith('off')), false);
  const player = { ...staffWith('after'), viewer: { role: null, me: null, signedIn: true } } as TournamentView;
  assert.equal(seesMoreThanPublished(player), false);
});

test('a staff copy taken from the file is asked for whole, since the API would call it current', async () => {
  const sinces: number[] = [];
  let own = false;
  const s = source({
    shown: viewAt(3, 'staff'),
    ownCopy: () => own,
    published: async () => ({ version: 4 }) as PublishedView,
    api: async since => {
      sinces.push(since);
      return since === 0 ? viewAt(4, 'staff') : null;
    }
  });
  await s.poll();
  assert.equal(s.shown()?.version, 4, 'decks shown to all: the file will do');
  own = true;
  await s.poll();
  await s.poll();
  assert.deepEqual(sinces, [0, 4], 'whole once, then only what changed');
});

test('a change the console announced asks the API once, until the file catches up', async () => {
  let announced = 5;
  let file = 3;
  const s = source({
    shown: viewAt(3),
    ownCopy: () => false,
    announced: () => announced,
    published: async () => ({ version: file }) as PublishedView,
    api: async () => viewAt(5)
  });
  await s.poll();
  assert.equal(s.shown()?.version, 5, 'the API has the change before the file does');
  await s.poll();
  assert.equal(s.calls.api, 1, 'asked once for the change, not on every poll');
  announced = 7;
  file = 7;
  await s.poll();
  assert.deepEqual([s.shown()?.version, s.calls.api], [7, 1], 'a file that already has the change is enough');
});

test('a failed API look reports failure, and failures wait longer up to five minutes', async () => {
  const s = source({ shown: viewAt(3, 'owner'), api: () => Promise.reject(new ApiError('Down', 503)) });
  assert.equal(await s.poll(), false);
  const offline = source({ shown: viewAt(3, 'owner'), api: () => Promise.reject(new TypeError('Failed to fetch')) });
  assert.equal(await offline.poll(), true, 'with no signal the server is not the one to spare, so the pace is kept');
  Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
  try {
    assert.equal(await offline.poll(), false, 'a phone that knows it is offline spares its battery');
  } finally {
    Reflect.deleteProperty(navigator, 'onLine');
  }
  assert.deepEqual(
    [0, 1, 2, 10].map(n => pollDelay(n)),
    [POLL_MS, 2 * POLL_MS, 4 * POLL_MS, 5 * 60_000]
  );
  assert.deepEqual(
    [0, 1, 10].map(n => pollDelay(n, SCREEN_POLL_MS)),
    [SCREEN_POLL_MS, 2 * SCREEN_POLL_MS, 5 * 60_000],
    'the big screen looks twice as often, and backs off to the same ceiling'
  );
});

test('a page with no event yet loads it again instead of polling for changes', async () => {
  const s = source({});
  assert.equal(await s.poll(), false);
  assert.deepEqual(s.calls, { api: 0, published: 0, reload: 1 });
});

/** Lets the looks the timers started run to the end. */
const settle = () =>
  new Promise<void>(resolve => {
    setImmediate(resolve);
  });

test('looks run on the schedule, one at a time, and back off after failures', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const answers = [false, false, true];
    let looks = 0;
    const polls = schedulePolls(
      async () => {
        looks += 1;
        return answers.shift() ?? true;
      },
      () => false
    );
    mock.timers.tick(POLL_MS);
    await settle();
    mock.timers.tick(pollDelay(1) - 1);
    await settle();
    assert.equal(looks, 1, 'the second look waits out the backoff');
    mock.timers.tick(1);
    await settle();
    assert.equal(looks, 2);
    polls.soon();
    mock.timers.tick(0);
    await settle();
    assert.equal(looks, 3, 'coming back online looks at once');
    polls.stop();
    mock.timers.tick(10 * POLL_MS);
    await settle();
    assert.equal(looks, 3);
  } finally {
    mock.timers.reset();
  }
});

test('a look under way when the page closes schedules nothing after it', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let finish: (ok: boolean) => void = () => undefined;
    let looks = 0;
    const polls = schedulePolls(
      () => {
        looks += 1;
        return new Promise<boolean>(resolve => {
          finish = resolve;
        });
      },
      () => false
    );
    mock.timers.tick(POLL_MS);
    polls.stop();
    finish(true);
    await settle();
    mock.timers.tick(10 * POLL_MS);
    await settle();
    assert.equal(looks, 1);
  } finally {
    mock.timers.reset();
  }
});

test('a hidden page skips its look and keeps the schedule', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let hidden = true;
    let looks = 0;
    const polls = schedulePolls(
      async () => {
        looks += 1;
        return true;
      },
      () => hidden
    );
    mock.timers.tick(POLL_MS);
    await settle();
    hidden = false;
    mock.timers.tick(POLL_MS);
    await settle();
    assert.equal(looks, 1);
    polls.stop();
  } finally {
    mock.timers.reset();
  }
});

test('a look asked for while one is under way follows it at once', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let finish: (ok: boolean) => void = () => undefined;
    let looks = 0;
    const polls = schedulePolls(
      () => {
        looks += 1;
        return new Promise<boolean>(resolve => {
          finish = resolve;
        });
      },
      () => false,
      SCREEN_POLL_MS
    );
    mock.timers.tick(SCREEN_POLL_MS);
    assert.equal(looks, 1);
    // A burst of changes during one request becomes one follow-up request.
    for (let i = 0; i < 1000; i += 1) {
      polls.soon();
    }
    assert.equal(looks, 1, 'announcements never overlap the request in flight');
    finish(true);
    await settle();
    mock.timers.tick(0);
    await settle();
    assert.equal(looks, 2, 'the change is looked for without waiting out the schedule');
    finish(true);
    await settle();
    mock.timers.tick(SCREEN_POLL_MS - 1);
    await settle();
    assert.equal(looks, 2, 'and the schedule carries on from there');
    polls.stop();
  } finally {
    mock.timers.reset();
  }
});

test('a page first shows the published file as nobody, and asks the API only when it cannot be read', async () => {
  let asked = 0;
  const api = async () => {
    asked += 1;
    return viewAt(7, 'owner');
  };
  const read = await firstView({ published: async () => ({ version: 6 }) as PublishedView, api });
  assert.deepEqual([read.version, read.viewer], [6, { role: null, me: null, via: null, signedIn: false }]);
  assert.equal(asked, 0, 'a room opening the page asks the functions for nothing');
  assert.equal((await firstView({ published: async () => null, api })).version, 7, 'not published yet');
  const unreachable = await firstView({ published: () => Promise.reject(new Error('blocked')), api });
  assert.equal(unreachable.viewer.role, 'owner', 'the API says who is asking');
  assert.equal(asked, 2);
});

test('a page back in view or back online looks at once, until it closes', () => {
  const heard = new Map<string, () => void>();
  const target = {
    addEventListener: (name: string, listener: () => void) => void heard.set(name, listener),
    removeEventListener: (name: string) => void heard.delete(name)
  };
  const page = { ...target, hidden: true };
  const globals = globalThis as { document?: unknown; window?: unknown };
  const before = { document: globals.document, window: globals.window };
  Object.assign(globals, { document: page, window: target });
  try {
    let looks = 0;
    const forget = lookOnReturn({ now: async () => void (looks += 1) });
    heard.get('visibilitychange')?.();
    assert.equal(looks, 0, 'going out of view is not a reason to look');
    page.hidden = false;
    heard.get('visibilitychange')?.();
    heard.get('online')?.();
    assert.equal(looks, 2);
    forget();
    assert.equal(heard.size, 0);
  } finally {
    Object.assign(globals, before);
  }
});

test('a page back in view asks who the viewer is at most every half minute, until it closes', () => {
  const heard = new Map<string, () => void>();
  const page = {
    hidden: true,
    addEventListener: (name: string, listener: () => void) => void heard.set(name, listener),
    removeEventListener: (name: string) => void heard.delete(name)
  };
  const globals = globalThis as { document?: unknown };
  const before = globals.document;
  globals.document = page;
  try {
    let now = 0;
    let asks = 0;
    const forget = askOnReturn(
      () => void (asks += 1),
      () => now
    );
    heard.get('visibilitychange')?.();
    assert.equal(asks, 0, 'going out of view is not a reason to ask');
    page.hidden = false;
    heard.get('visibilitychange')?.();
    now = FALLBACK_MS - 1;
    heard.get('visibilitychange')?.();
    assert.equal(asks, 1, 'back again within the half minute asks nothing more');
    now = FALLBACK_MS;
    heard.get('visibilitychange')?.();
    assert.equal(asks, 2);
    forget();
    assert.equal(heard.size, 0);
  } finally {
    globals.document = before;
  }
});

test('unchanged published and API responses count as successful checks, throttled fallback does not', async () => {
  let checks = 0;
  const published = source({
    shown: viewAt(3),
    published: async () => ({ version: 3 }) as PublishedView,
    checked: () => {
      checks += 1;
    }
  });
  await published.poll();
  assert.equal(checks, 1);
  const fallback = source({
    shown: viewAt(3),
    checked: () => {
      checks += 1;
    }
  });
  await fallback.poll();
  assert.equal(checks, 2, '204 / unchanged API check counts');
  await fallback.poll();
  assert.equal(checks, 2, 'a skipped API request never claims freshness');
});

test('a failed fallback stays failed while throttled; explicit retry checks immediately', async () => {
  const error = { status: 403 };
  let failure: unknown;
  let checks = 0;
  let down = true;
  const s = source({
    shown: viewAt(3),
    api: async () => {
      if (down) {
        throw error;
      }
      return null;
    },
    failed: err => {
      failure = err;
    },
    checked: () => {
      checks += 1;
    }
  });
  assert.equal(await s.poll(), false);
  assert.equal(failure, error);
  assert.equal(await s.poll(), true);
  assert.equal(checks, 0);
  down = false;
  s.poll.retry();
  assert.equal(await s.poll(), true);
  assert.equal(checks, 1);
  assert.equal(s.calls.api, 2);
});

test('an ask the API never answered holds the next back a quarter minute, and not past a return', async () => {
  let dark = true;
  const s = source({
    shown: viewAt(3),
    api: async () => {
      if (dark) {
        throw new ApiError('no answer', 0);
      }
      return viewAt(4);
    }
  });
  assert.equal(await s.poll(), true, 'and the next look keeps its pace');
  await s.poll();
  assert.equal(s.calls.api, 1, 'however often the page looks');
  s.tick(15_000);
  await s.poll();
  assert.equal(s.calls.api, 2);
  dark = false;
  s.poll.wary();
  await s.poll();
  assert.equal(s.calls.api, 2, 'a return asks at once only if the last ask was not a moment ago');
  s.tick(3_000);
  s.poll.wary();
  await s.poll();
  assert.equal(s.shown()?.version, 4);
  s.tick(3_000);
  s.poll.wary();
  await s.poll();
  assert.equal(s.calls.api, 3, 'while an answer holds for its half minute, return or not');
});

test('an API answer older than the page is no good check', async () => {
  let checks = 0;
  const s = source({
    shown: viewAt(5),
    api: async () => viewAt(4),
    apply: () => undefined,
    checked: () => {
      checks += 1;
    }
  });
  await s.poll();
  assert.deepEqual([s.calls.api, checks], [1, 0]);
});

test('a look replaced as it waited on the file asks nothing, and an answer to one says nothing of the viewer', async () => {
  let file: (published: PublishedView | null) => void = () => undefined;
  let reads: Promise<PublishedView | null> = new Promise(resolve => {
    file = resolve;
  });
  const s = source({ shown: viewAt(3), ownCopy: () => false, published: () => reads });
  const before = s.poll();
  reads = Promise.resolve({ version: 4 } as PublishedView);
  await s.poll();
  file(null);
  assert.equal(await before, true);
  assert.deepEqual([s.shown()?.version, s.calls.api], [4, 0]);

  const answers: ((view: TournamentView) => void)[] = [];
  const api = () =>
    new Promise<TournamentView>(resolve => {
      answers.push(resolve);
    });
  const own = source({ shown: viewAt(1, 'staff'), api });
  const [first, second] = [own.poll(), own.poll()];
  answers[1]?.(viewAt(3, 'staff'));
  await second;
  answers[0]?.(viewAt(2));
  await first;
  assert.deepEqual([own.shown()?.version, own.shown()?.viewer.role], [3, 'staff']);
});

test('a look replaced by a later one does not report its failure over what that one found', async () => {
  const failures: unknown[] = [];
  let fail: (error: Error) => void = () => undefined;
  let file: PublishedView | null = null;
  const s = source({
    shown: viewAt(3),
    published: async () => file,
    api: () =>
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    failed: error => failures.push(error)
  });
  const before = s.poll();
  await settle();
  file = { version: 4 } as PublishedView;
  await s.poll();
  fail(new Error('the old connection died'));
  await before;
  assert.deepEqual([s.shown()?.version, failures], [4, []]);
});

test('a published copy behind what another tab announced is no good check while the API fails', async () => {
  let checks = 0;
  const failures: unknown[] = [];
  let down = true;
  const s = source({
    shown: viewAt(2),
    ownCopy: () => false,
    announced: () => 3,
    published: async () => ({ version: 2 }) as PublishedView,
    api: async () => {
      if (down) {
        throw new TypeError('Failed to fetch');
      }
      return viewAt(3);
    },
    checked: () => {
      checks += 1;
    },
    failed: error => failures.push(error)
  });
  await s.poll();
  await s.poll();
  assert.deepEqual([checks, failures.length], [0, 2], 'each read of the stale file leaves the failure standing');
  down = false;
  assert.equal(await s.poll(), true);
  assert.deepEqual([checks, s.shown()?.version], [1, 3]);
  assert.equal(await s.poll(), true);
  assert.equal(checks, 2, 'once the page holds the announced version, the file is enough again');
});

test('the console looks every four seconds on Pairings while tables are open, like the big screen, and less often otherwise', async () => {
  assert.deepEqual(
    [consoleEvery(true, true), consoleEvery(true, false), consoleEvery(false, true)],
    [SCREEN_POLL_MS, 15_000, 30_000]
  );
  assert.equal(SCREEN_POLL_MS, 4_000);
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let every = 30_000;
    let looks = 0;
    const polls = schedulePolls(
      async () => {
        looks += 1;
        return true;
      },
      () => false,
      () => every
    );
    every = SCREEN_POLL_MS;
    mock.timers.tick(30_000);
    await settle();
    assert.equal(looks, 1);
    mock.timers.tick(SCREEN_POLL_MS);
    await settle();
    assert.equal(looks, 2, 'each wait reads the interval again');
    polls.stop();
  } finally {
    mock.timers.reset();
  }
});

test('a viewer learned while the file was read is not undone by it', async () => {
  let shown = viewAt(3);
  const s = source({
    current: () => shown,
    ownCopy: () => false,
    published: async () => {
      shown = viewAt(3, 'staff');
      return { version: 4 } as PublishedView;
    },
    apply: view => {
      shown = view;
    }
  });
  await s.poll();
  assert.deepEqual([shown.version, shown.viewer.role], [4, 'staff']);
});

test('a file older than the page is no good check until the API, asked once, says the page is current', async () => {
  let checks = 0;
  const s = source({
    shown: viewAt(12),
    published: async () => ({ version: 11 }) as PublishedView,
    checked: () => {
      checks += 1;
    }
  });
  await s.poll();
  assert.deepEqual([checks, s.calls.api], [0, 0], 'the edge is usually seconds behind');
  await s.poll();
  assert.deepEqual([checks, s.calls.api], [1, 1], 'still behind, so the API settles it');
  await s.poll();
  assert.deepEqual([checks, s.calls.api, s.shown()?.version], [2, 1, 12], 'and is not asked again for the same file');
});

/** `pods`: for each, whether its table's result is still open. */
const eventAt = (version: number, state: { started?: boolean; finished?: boolean; pods?: boolean[] } = {}) =>
  ({
    ...viewAt(version),
    pending: [],
    settings: { ...DEFAULT_SETTINGS, finished: state.finished ?? false },
    tournament: {
      ...(state.started ? { startedAt: 1 } : {}),
      pods: (state.pods ?? []).map((open, category) => ({
        category,
        rounds: [
          { number: 1, kind: 'swiss', matches: [{ table: 1, p1: 'a', p2: 'b', outcome: open ? 'pending' : 'p1' }] }
        ]
      }))
    }
  }) as unknown as TournamentView;
const never = () =>
  new Promise<never>(() => {
    // Never answers.
  });

test('a slow file is not given up: the API is asked beside it, and the first to arrive is shown', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let land: (view: PublishedView) => void = () => undefined;
    let asked = 0;
    const slow = (api: () => Promise<TournamentView>) =>
      firstView({
        published: () =>
          new Promise(resolve => {
            land = resolve;
          }),
        api: () => {
          asked += 1;
          return api();
        }
      });
    const file = slow(never);
    mock.timers.tick(4_999);
    await settle();
    assert.equal(asked, 0);
    mock.timers.tick(1);
    await settle();
    assert.equal(asked, 1);
    land({ version: 6 } as PublishedView);
    assert.equal((await file).version, 6);
    const api = slow(async () => viewAt(7));
    mock.timers.tick(5_000);
    assert.equal((await api).version, 7);
    const down = new ApiError('Down', 503);
    await assert.rejects(firstView({ published: async () => null, api: () => Promise.reject(down) }), down);
  } finally {
    mock.timers.reset();
  }
});

test('a kept copy shows once the read is late, and last round’s tables only once it is very late', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const shownAfter = async (kept: TournamentView, ms: number, age = 3_600_000) => {
      let shown: TournamentView | undefined;
      void firstCopy(never(), kept, age, () => false).then(view => {
        shown = view;
      });
      mock.timers.tick(ms);
      await settle();
      return shown === kept;
    };
    assert.deepEqual([await shownAfter(eventAt(3), 499), await shownAfter(eventAt(3), 500)], [false, true]);
    const playing = eventAt(3, { started: true });
    assert.deepEqual([await shownAfter(playing, 3_999), await shownAfter(playing, 4_000)], [false, true]);
    assert.equal(await shownAfter(eventAt(3, { started: true, finished: true }), 500), true);
    const twoPods = (second: boolean) => eventAt(3, { started: true, pods: [true, second] });
    assert.equal(await shownAfter(twoPods(true), 500, 59_000), true, 'heard a moment ago, every pod still playing');
    assert.equal(await shownAfter(twoPods(true), 500, 60_000), false);
    assert.equal(await shownAfter(twoPods(false), 500, 0), false, 'a pod that is done may have its next round');
    const kept = eventAt(3);
    const fresh = eventAt(4);
    assert.equal(await firstCopy(Promise.resolve(fresh), kept, 0, () => false), fresh);
    assert.equal(await firstCopy(Promise.reject(new Error('offline')), kept, 0, () => false), kept);
    await assert.rejects(
      firstCopy(Promise.reject(new Error('gone')), kept, 0, () => true),
      /gone/
    );
    await assert.rejects(
      firstCopy(Promise.reject(new Error('offline')), null, 0, () => false),
      /offline/
    );
  } finally {
    mock.timers.reset();
  }
});

test('a page back from away asks the API beside a file that stays silent, and a page that is only slow does not', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let land: (view: PublishedView) => void = () => undefined;
    const s = source({
      shown: viewAt(3),
      published: () =>
        new Promise(resolve => {
          land = resolve;
        }),
      api: async () => viewAt(4)
    });
    const slow = s.poll();
    mock.timers.tick(14_000);
    await settle();
    assert.equal(s.calls.api, 0, 'a slow room does not turn to the API');
    land({ version: 3 } as PublishedView);
    await slow;
    s.poll.wary();
    const back = s.poll();
    mock.timers.tick(3_000);
    await back;
    assert.deepEqual([s.calls.api, s.shown()?.version], [1, 4]);
    land({ version: 5 } as PublishedView);
    await settle();
    assert.equal(s.shown()?.version, 5, 'the file still counts when it lands');
  } finally {
    mock.timers.reset();
  }
});

test('a page back in view looks at once, though a look from before is still waiting', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let looks = 0;
    const polls = schedulePolls(
      () => {
        looks += 1;
        return looks === 1 ? never() : Promise.resolve(true);
      },
      () => false
    );
    mock.timers.tick(POLL_MS);
    void polls.now();
    mock.timers.tick(0);
    await settle();
    assert.equal(looks, 2);
    mock.timers.tick(POLL_MS);
    await settle();
    assert.equal(looks, 3, 'and the schedule carries on from it');
    polls.stop();
  } finally {
    mock.timers.reset();
  }
});
