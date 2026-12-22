/**
 * How an event's public page holds its event: the copy it first shows, whose
 * page it is, and how it catches up once the event answers again.
 *
 * Run by event-view.test.ts under the browser build of solid-js, the one the
 * site ships; the server build the test runner resolves cannot make a resource.
 */

import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { createRoot } from 'solid-js';

import { emptyTournament } from '../../shared/tournament/create.ts';
import { DEFAULT_SETTINGS, type TournamentView } from '../../shared/tournament/view.ts';
import { announceChange } from '../../src/lib/tournament/changes.ts';
import { keepEventCopy, readEventCopy } from '../../src/lib/tournament/eventCopies.ts';
import { latestValue } from '../../src/lib/resource.ts';
import { createView, missing } from '../../src/pages/tournaments/eventView.ts';

const NOBODY: TournamentView['viewer'] = { role: null, me: null, via: null, signedIn: false };

const event = (code: string, version: number, extra: Partial<TournamentView> = {}): TournamentView => ({
  code,
  mode: 'swiss',
  version,
  updatedAt: 0,
  tournament: emptyTournament({ name: code }),
  pending: [],
  reports: [],
  divisions: {},
  decks: {},
  settings: DEFAULT_SETTINGS,
  viewer: NOBODY,
  ...extra
});

const page = Object.assign(new EventTarget(), { hidden: false });
Object.assign(globalThis, { document: page, window: new EventTarget() });
const realFetch = globalThis.fetch;
/** What each source answers: an event, a status it fails with, or null for no signal. */
type Answer = TournamentView | number | null | Promise<Response>;
const asked = { file: 0, api: 0 };

function answering(sources: { file: Answer; api: Answer }) {
  Object.assign(asked, { file: 0, api: 0 });
  globalThis.fetch = (async (url: string) => {
    const from = url.includes('/tournaments/v1/') ? 'file' : 'api';
    asked[from] += 1;
    const answer = sources[from];
    if (answer === null) {
      throw new TypeError('Failed to fetch');
    }
    if (answer instanceof Promise) {
      return answer;
    }
    return typeof answer === 'number' ? Response.json({ error: 'No' }, { status: answer }) : Response.json(answer);
  }) as typeof fetch;
  return sources;
}

afterEach(() => {
  globalThis.fetch = realFetch;
  page.hidden = false;
});

const settled = (ms = 20) =>
  new Promise(resolve => {
    setTimeout(resolve, ms);
  });

async function onPage(code: string, signedIn: boolean, run: (view: ReturnType<typeof createView>) => Promise<void>) {
  await createRoot(async dispose => {
    const held = createView(
      () => code,
      () => signedIn,
      { every: 60_000, decks: true }
    );
    try {
      await settled();
      await run(held);
    } finally {
      dispose();
    }
  });
}

test('a page shows the published file, asks who a signed-in viewer is, and follows what they do', async () => {
  const mine: TournamentView['viewer'] = { role: null, me: 'k1', via: 'claim', signedIn: true };
  answering({ file: event('VIEW01', 3), api: event('VIEW01', 3, { viewer: mine }) });
  await onPage('VIEW01', true, async ({ view, take, unlinked, whoAmI, freshness }) => {
    assert.deepEqual([latestValue(view)?.viewer, asked.api], [mine, 1]);
    assert.equal(freshness().failure, null);
    assert.equal(readEventCopy('VIEW01', Date.now())?.view.version, 3, 'kept for the next load');
    take(event('VIEW01', 5));
    assert.deepEqual([latestValue(view)?.version, latestValue(view)?.viewer.me], [5, 'k1']);
    take(event('VIEW01', 4));
    assert.equal(latestValue(view)?.version, 5, 'never an older copy over a newer');
    unlinked();
    assert.deepEqual(latestValue(view)?.viewer, { ...mine, me: null, via: null });
    whoAmI();
    await settled();
    assert.deepEqual([latestValue(view)?.version, latestValue(view)?.viewer.me], [5, 'k1'], 'an older one says who');
  });
});

test('with no signal the kept copy shows as behind, until a look finds the event', async () => {
  keepEventCopy(event('VIEW02', 2), 1_000);
  const sources = answering({ file: null, api: null });
  await onPage('VIEW02', false, async ({ view, freshness, retry }) => {
    assert.deepEqual([latestValue(view)?.version, freshness().kept, freshness().checkedAt], [2, true, 1_000]);
    sources.file = event('VIEW02', 4);
    await retry();
    assert.deepEqual([latestValue(view)?.version, freshness().kept], [4, undefined]);
  });
});

test('a first load that failed is tried again on Retry, and one with no such event is not', async () => {
  const sources = answering({ file: 404, api: 503 });
  await onPage('VIEW03', false, async ({ view, freshness, retry }) => {
    assert.equal(freshness().failure, 'unavailable');
    assert.equal(missing(view.error), false);
    sources.file = event('VIEW03', 1);
    await retry();
    assert.equal(latestValue(view)?.version, 1);
  });
  answering({ file: 404, api: 404 });
  await onPage('VIEW04', false, async ({ view, retry }) => {
    assert.equal(missing(view.error), true);
    await retry();
    assert.equal(asked.api, 1);
  });
});

test('a page back in view, or told of a change by another tab, looks at once', async () => {
  const sources = answering({ file: event('VIEW05', 1), api: event('VIEW05', 1) });
  await onPage('VIEW05', false, async ({ view, freshness }) => {
    const show = (hidden: boolean) => {
      page.hidden = hidden;
      page.dispatchEvent(new Event('visibilitychange'));
    };
    show(true);
    sources.file = event('VIEW05', 2);
    show(false);
    await settled();
    assert.equal(latestValue(view)?.version, 2);
    assert.ok(freshness().checkedAt);
    sources.file = event('VIEW05', 3);
    announceChange('VIEW05', 3);
    await settled(60);
    assert.equal(latestValue(view)?.version, 3);
  });
});
