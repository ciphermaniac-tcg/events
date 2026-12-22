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
    assert.deepEqual([latestValue(view)?.version, freshness().checkedAt], [2, 1_000]);
    assert.ok(freshness().kept);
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

test('a kept copy shows when the event is slow to answer, and the answer still lands', async () => {
  keepEventCopy(event('VIEW06', 2), 1_000);
  let land: (response: Response) => void = () => undefined;
  answering({
    file: new Promise<Response>(resolve => {
      land = resolve;
    }),
    api: null
  });
  await onPage('VIEW06', false, async ({ view, freshness }) => {
    assert.equal(latestValue(view), undefined, 'the event has a moment to answer first');
    await settled(550);
    assert.deepEqual([latestValue(view)?.version, freshness().kept === undefined], [2, false]);
    land(Response.json(event('VIEW06', 3)));
    await settled();
    assert.deepEqual([latestValue(view)?.version, freshness().kept], [3, undefined]);
  });
});

test('a published file older than the kept copy gives way to what the API says', async () => {
  keepEventCopy(event('VIEW07', 5), 1_000);
  answering({ file: event('VIEW07', 4), api: event('VIEW07', 5) });
  await onPage('VIEW07', false, async ({ view, freshness }) => {
    assert.deepEqual([latestValue(view)?.version, asked.api, freshness().kept], [5, 1, undefined]);
  });
});

test('a copy the API gave staff is never kept, and the page hidden dates the one that is', async () => {
  const staff: TournamentView['viewer'] = { role: 'staff', me: null, via: null, signedIn: true };
  const sources = answering({ file: 404, api: event('VIEW08', 2, { viewer: staff }) });
  await onPage('VIEW08', true, async ({ view, whoAmI }) => {
    // The same copy, once the account is no longer staff.
    sources.api = event('VIEW08', 1, { viewer: { ...staff, role: null } });
    whoAmI();
    await settled();
    assert.equal(latestValue(view)?.viewer.role, null);
    assert.equal(readEventCopy('VIEW08', Date.now()), null);
  });
  answering({ file: event('VIEW09', 1), api: null });
  await onPage('VIEW09', false, async ({ retry }) => {
    const first = readEventCopy('VIEW09', Date.now())?.savedAt ?? 0;
    await settled(5);
    await retry();
    page.hidden = true;
    page.dispatchEvent(new Event('visibilitychange'));
    assert.ok((readEventCopy('VIEW09', Date.now())?.savedAt ?? 0) > first);
  });
});

const STAFF: TournamentView['viewer'] = { role: 'staff', me: null, via: null, signedIn: true };

/** The published file, on its way until `land`. */
function late(code: string, api: Answer) {
  let land: (response: Response) => void = () => undefined;
  const file = new Promise<Response>(resolve => {
    land = resolve;
  });
  keepEventCopy(event(code, 2), 1_000);
  return { sources: answering({ file, api }), land };
}

test('a published file landing late takes nothing from what staff were shown meanwhile', async () => {
  const { land } = late('VIEW10', event('VIEW10', 3, { viewer: STAFF, updatedAt: 7 }));
  await onPage('VIEW10', true, async ({ view }) => {
    await settled(550);
    assert.equal(latestValue(view)?.viewer.role, 'staff');
    land(Response.json(event('VIEW10', 3)));
    await settled();
    assert.deepEqual([latestValue(view)?.viewer.role, latestValue(view)?.updatedAt], ['staff', 7]);
    assert.equal(readEventCopy('VIEW10', Date.now())?.view.version, 2, 'and their copy stays off the device');
  });
});

test('an older staff answer, not taken, does not make the staff copy shown one to keep', async () => {
  const sources = answering({ file: 404, api: event('VIEW11', 5, { viewer: STAFF }) });
  await onPage('VIEW11', true, async ({ view, whoAmI }) => {
    for (const [version, role] of [
      [4, 'staff'],
      [3, null]
    ] as const) {
      sources.api = event('VIEW11', version, { viewer: { ...STAFF, role } });
      whoAmI();
      await settled();
    }
    assert.deepEqual([latestValue(view)?.version, latestValue(view)?.viewer.role], [5, null]);
    assert.equal(readEventCopy('VIEW11', Date.now()), null);
  });
});

test('answers all older than the kept copy leave it unconfirmed, until one is not', async () => {
  keepEventCopy(event('VIEW12', 5), 1_000);
  const sources = answering({ file: event('VIEW12', 4), api: event('VIEW12', 4) });
  await onPage('VIEW12', true, async ({ view, freshness, retry }) => {
    const stands = () => [latestValue(view)?.version, freshness().kept !== undefined];
    assert.deepEqual(stands(), [5, true]);
    await retry();
    await retry();
    assert.deepEqual(stands(), [5, true]);
    sources.file = event('VIEW12', 5);
    await retry();
    assert.deepEqual(stands(), [5, false]);
  });
});

test('an event found gone while its kept copy shows is gone from the page and the device', async () => {
  const { sources, land } = late('VIEW13', 404);
  await onPage('VIEW13', false, async ({ view }) => {
    await settled(550);
    assert.equal(latestValue(view)?.version, 2);
    // The edge goes on giving its file for a while.
    sources.file = event('VIEW13', 3);
    land(new Response(null, { status: 404 }));
    await settled(60);
    assert.equal(missing(view.error), true);
    assert.equal(readEventCopy('VIEW13', Date.now()), null);
  });
});

test('a page closed as it waits on the file asks the API nothing', async () => {
  const { land } = late('VIEW14', event('VIEW14', 3));
  await onPage('VIEW14', false, () => Promise.resolve());
  land(new Response(null, { status: 404 }));
  await settled();
  assert.deepEqual(asked, { file: 1, api: 0 });
});

test('a page closed on its kept copy leaves that be, whatever the read says then', async () => {
  const { sources } = late('VIEW15', null);
  let answer: (response: Response) => void = () => undefined;
  sources.file = 404;
  sources.api = new Promise<Response>(resolve => {
    answer = resolve;
  });
  await onPage('VIEW15', false, async () => void (await settled(550)));
  answer(new Response('{}', { status: 404 }));
  await settled();
  assert.deepEqual([readEventCopy('VIEW15', Date.now())?.view.version, asked.file], [2, 1]);
});

test('an answer from before what another tab announced leaves the kept copy unconfirmed', async () => {
  keepEventCopy(event('VIEW16', 5), 1_000);
  const sources = answering({ file: 404, api: null });
  await onPage('VIEW16', false, async ({ view, freshness, retry }) => {
    let answer: (response: Response) => void = () => undefined;
    sources.api = new Promise<Response>(resolve => {
      answer = resolve;
    });
    const asking = retry();
    await settled();
    announceChange('VIEW16', 6);
    await settled();
    sources.file = event('VIEW16', 6);
    answer(new Response(null, { status: 204 }));
    await asking;
    assert.deepEqual([latestValue(view)?.version, freshness().kept !== undefined], [5, true]);
    await settled(60);
    assert.deepEqual([latestValue(view)?.version, freshness().kept !== undefined], [6, false]);
  });
});

test('a first read from before what another tab announced shows unconfirmed, until the API answers', async () => {
  let land: (response: Response) => void = () => undefined;
  const file = new Promise<Response>(resolve => {
    land = resolve;
  });
  const sources = answering({ file, api: null });
  await onPage('VIEW17', false, async ({ view, freshness, retry }) => {
    const stands = () => [latestValue(view)?.version, freshness().kept !== undefined];
    announceChange('VIEW17', 6);
    await settled();
    land(Response.json(event('VIEW17', 5)));
    await settled();
    assert.deepEqual(stands(), [5, true]);
    sources.file = event('VIEW17', 5);
    await retry();
    assert.deepEqual(stands(), [5, true], 'the file, still older, settles nothing');
    // What was announced is nowhere to be read: asked since, the API has the last word.
    sources.api = Promise.resolve(new Response(null, { status: 204 }));
    await retry();
    assert.deepEqual(stands(), [5, false]);
  });
});
