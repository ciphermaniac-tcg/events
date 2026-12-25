/**
 * Recovery from a lazy chunk that a deploy removed.
 *
 * The DOM side is a listener and a reload; the part worth pinning is the
 * guard, since getting it wrong means either a blank route (never reload) or a
 * reload loop (always reload).
 */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { createRoot } from 'solid-js';
import {
  installPreloadRecovery,
  isRecoveringPreload,
  lazyAside,
  lazyChunk,
  retryOnceAnswering,
  tryAgain,
  warmChunks
} from '../../src/lib/preloadRecovery.ts';
import { deferred } from '../__utils__/deferred.ts';

const turn = () =>
  new Promise(resolve => {
    setImmediate(resolve);
  });

/** Lets a question the page asked be answered, and what follows from the answer. */
async function settled() {
  await turn();
  await turn();
}

/** A browser for the listener: a counted reload, whether one is still allowed, and a site that answers or doesn't. */
function fakeBrowser(t: TestContext, answers: () => boolean, again = true) {
  const target = new EventTarget();
  const seen = { reloads: 0, recoveringAtReload: false, asked: 0 };
  const browser: Record<string, unknown> = {
    addEventListener: target.addEventListener.bind(target),
    window: {
      requestIdleCallback: (run: () => void) => run(),
      cmAgain: () => again,
      cmReload: () => {
        seen.reloads += 1;
        seen.recoveringAtReload = isRecoveringPreload();
      },
      cmBack: async () => {
        seen.asked += 1;
        // As a request would, it answers after whatever the page already has under way.
        await turn();
        return answers();
      }
    }
  };
  const original = Object.keys(browser).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(browser)) {
    Object.defineProperty(globalThis, key, { value, configurable: true });
  }
  t.after(() => {
    for (const [key, descriptor] of original) {
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor);
      } else {
        Reflect.deleteProperty(globalThis, key);
      }
    }
  });
  installPreloadRecovery();
  /** Fires a preload failure and lets the probe settle. */
  const fail = async () => {
    const event = new Event('vite:preloadError', { cancelable: true });
    target.dispatchEvent(event);
    await settled();
    return event;
  };
  return { seen, fail };
}

test('a lost chunk reloads the page once the site answers, loading until then', async t => {
  const { seen, fail } = fakeBrowser(t, () => true);
  const failed = await fail();
  assert.equal(failed.defaultPrevented, true);
  assert.equal(seen.asked, 1);
  assert.equal(seen.reloads, 1);
  assert.equal(seen.recoveringAtReload, true);
});

test('a page that has had its reload shows the error rather than loop', async t => {
  const { seen, fail } = fakeBrowser(t, () => true, false);
  const failed = await fail();
  assert.equal(failed.defaultPrevented, false);
  assert.equal(seen.reloads, 0);
  assert.equal(isRecoveringPreload(), false);
});

test('Try again may reload a page that has had its reload, once for each press', async t => {
  const { seen, fail } = fakeBrowser(t, () => true, false);
  const Page = lazyChunk(async () => {
    await fail();
    throw new TypeError('Failed to fetch dynamically imported module');
  });
  let retried: Promise<unknown> | undefined;
  tryAgain(() => {
    retried = assert.rejects(Page.preload());
  });
  await retried;
  assert.equal(seen.reloads, 1);
  await assert.rejects(Page.preload());
  assert.equal(seen.reloads, 1);
});

test('Try again reloads the page whatever else is on its way, and only for the load it started', async t => {
  const { seen, fail } = fakeBrowser(t, () => true, false);
  const lose = async () => {
    await fail();
    throw new TypeError('Failed to fetch dynamically imported module');
  };
  // Pressed while another panel is still being fetched ahead.
  const ahead = deferred<void>();
  warmChunks([() => ahead.promise]);
  let retried: Promise<unknown> | undefined;
  tryAgain(() => {
    retried = assert.rejects(lazyChunk(lose).preload());
  });
  await retried;
  ahead.resolve();
  assert.equal(seen.reloads, 1);
  // Asked for a beat after the press, by a page inside another, and lost once some other chunk has arrived.
  const other = deferred<{ default: () => null }>();
  const arrived = lazyChunk(() => other.promise).preload();
  tryAgain(() => {
    retried = Promise.resolve().then(() => assert.rejects(lazyChunk(() => arrived.then(lose)).preload()));
  });
  other.resolve({ default: () => null });
  await retried;
  assert.equal(seen.reloads, 2);
  // Pressed on an error no chunk caused, it leaves nothing behind for a chunk fetched ahead later.
  tryAgain(() => undefined);
  await new Promise(resolve => {
    setTimeout(resolve, 1);
  });
  await new Promise<void>(resolve => {
    warmChunks([() => assert.rejects(lazyChunk(lose).preload()).then(resolve)]);
  });
  assert.equal(seen.reloads, 2);
});

test('a chunk that failed with the site out of reach does not reload into the offline page', async t => {
  const { seen, fail } = fakeBrowser(t, () => false);
  const failed = await fail();
  assert.equal(failed.defaultPrevented, true);
  assert.equal(seen.reloads, 0);
  // The boundary shows its error.
  assert.equal(isRecoveringPreload(), false);
});

test('a chunk fetched ahead of need fails quietly, without a reload', async t => {
  const { seen, fail } = fakeBrowser(t, () => true);
  let failed: Event | undefined;
  warmChunks([
    async () => {
      failed = await fail();
      throw new TypeError('Failed to fetch dynamically imported module');
    }
  ]);
  await new Promise(resolve => {
    setTimeout(resolve, 10);
  });
  assert.equal(failed?.defaultPrevented, false);
  assert.equal(seen.reloads, 0);
  // Once the warming is over, a failure the page asked for recovers as before.
  await fail();
  assert.equal(seen.reloads, 1);
});

test('a chunk the page shows unasked fails without a reload, unless one someone asked for fails with it', async t => {
  const { seen, fail } = fakeBrowser(t, () => true);
  const lose = () => {
    void fail();
    return Promise.resolve(undefined as never);
  };
  await assert.rejects(lazyAside(lose).preload());
  await settled();
  assert.equal(seen.reloads, 0);
  await Promise.allSettled([lazyAside(lose).preload(), lazyChunk(lose).preload()]);
  await settled();
  assert.equal(seen.reloads, 1);
});

test('a chunk that answered with nothing fails, and is asked for again next time', async () => {
  let calls = 0;
  const Chunk = lazyChunk(() => {
    calls += 1;
    return Promise.resolve(undefined as never);
  });
  await assert.rejects(Chunk.preload(), /A chunk did not load/);
  await assert.rejects(Chunk.preload());
  assert.equal(calls, 2);
});

test('an error left by a lost connection is tried again by itself once the site answers, any other is not', async t => {
  let inReach = false;
  const { fail } = fakeBrowser(t, () => inReach);
  let retries = 0;
  const show = () =>
    createRoot(dispose => {
      retryOnceAnswering(() => {
        retries += 1;
        dispose();
      });
    });
  await fail();
  t.mock.timers.enable({ apis: ['setInterval'] });
  const pass = async () => {
    t.mock.timers.tick(5_000);
    await new Promise(setImmediate);
  };
  show();
  await pass();
  assert.equal(retries, 0);
  inReach = true;
  await pass();
  assert.equal(retries, 1);
  // The page's own error, with the site in reach.
  show();
  await pass();
  assert.equal(retries, 1);
});

test('a chunk that stalls has the site asked for it every five seconds, until it is in', async t => {
  const { seen } = fakeBrowser(t, () => true);
  t.mock.timers.enable({ apis: ['setInterval'] });
  let arrive: (module: { default: () => null }) => void = () => undefined;
  const Chunk = lazyChunk(
    () =>
      new Promise<{ default: () => null }>(resolve => {
        arrive = resolve;
      })
  );
  const loaded = Chunk.preload();
  t.mock.timers.tick(10_000);
  assert.equal(seen.asked, 2);
  arrive({ default: () => null });
  await loaded;
  t.mock.timers.tick(10_000);
  assert.equal(seen.asked, 2);
});
