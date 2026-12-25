/**
 * Recovery for lazy-route chunks that a deploy has removed.
 *
 * Every route below the home page is code-split, so a tab left open across a
 * deploy still holds the previous shell — and that shell points at
 * content-hashed chunks the server no longer has. The next navigation then
 * fails inside Vite's preload helper ("Unable to preload CSS for
 * /assets/<Page>-<hash>.css") and the route never renders. Pages makes the
 * failure quieter and stranger than a plain 404: with no top-level 404.html it
 * answers a missing asset with the HTML shell, so the stylesheet request comes
 * back 200 with the wrong type.
 *
 * Vite dispatches a cancelable `vite:preloadError` before throwing, which is
 * the hook: reload once and the tab picks up the current shell. Vite fires it
 * for a dropped connection too, where a reload would trade the page for the
 * browser's offline screen, so the reload waits on the site answering.
 * @module src/lib/preloadRecovery
 */

import { type Component, createSignal, lazy, onCleanup } from 'solid-js';

/** How often a page with a chunk outstanding, or failed, asks whether the site answers. */
const PROBE_MS = 5_000;

const [recovering, setRecovering] = createSignal(false);

/** Chunks being fetched ahead of need, whose failures are theirs to keep (see warmChunks). */
let warming = 0;

/** Chunks that failed and may bring a reload, until the site was asked. */
let lost = 0;

/** 1 for the moment after Try again is pressed: a load that starts in it is the one asked for. */
let pressing = 0;

/** Loads under way that Try again asked for, whose failure may reload the page however lately it last did. */
let pressed = 0;

/** Whether the site was out of reach when last asked, as a chunk failed: its answering is then reason to try again. */
let outOfReach = false;

/** A prevented import can still fail in its caller before the reload finishes. Reactive: it ends if the site is out of reach. */
export const isRecoveringPreload = recovering;

/**
 * Asks whether the site answers now, as index.html does for the page's own
 * script, which also clears what Safari remembers of a failed file. A chunk
 * that failed while it does was a deploy's; one that failed while it doesn't
 * was the connection's, and a reload would only land on the browser's offline
 * page.
 */
async function siteAnswers(): Promise<boolean> {
  const answers = await window.cmBack();
  outOfReach = !answers;
  return answers;
}

/**
 * Tries again, through `retry`, the first time the site answers, until the
 * boundary it is for moves on. Only for a chunk lost to the connection, unless
 * `always`: any other error would come straight back. Chromium keeps a failed
 * import for the life of the page, so there the retry fails at once and the
 * page reloads. A panel leaves that to whoever is at work around it.
 */
export function retryOnceAnswering(retry: () => void, always = outOfReach): void {
  if (always) {
    let shown = true;
    const timer = setInterval(() => void siteAnswers().then(answers => answers && shown && retry()), PROBE_MS);
    onCleanup(() => {
      shown = false;
      clearInterval(timer);
    });
  }
}

/** Try again, pressed on a page that failed: Chromium keeps its failed import, so there only a reload helps. */
export function tryAgain(retry: () => void): void {
  pressing = 1;
  // Not at once: a page drawn inside another starts its load a beat after the outer one is back.
  setTimeout(() => (pressing = 0));
  retry();
}

/**
 * Reload once when a lazy chunk fails to preload and the site still answers.
 *
 * Call at startup. Without a listener Vite rethrows, which in practice means a
 * blank route for anyone whose tab predates the running deploy. Out of reach,
 * the failure is left to the boundary around the panel or page: a page tries
 * again when the site answers, a panel offers to.
 */
export function installPreloadRecovery(): void {
  addEventListener('vite:preloadError', event => {
    if (warming > 0 && !pressed) {
      return;
    }
    // One reload fixes a stale shell. A failure soon after means the asset is genuinely gone, so the
    // error surfaces instead of the page spinning.
    const reloads = pressed || window.cmAgain();
    if (reloads) {
      event.preventDefault();
    }
    setRecovering(true);
    lost += 1;
    void siteAnswers().then(answers => {
      const wanted = lost > 0;
      lost = 0;
      if (answers && reloads && wanted) {
        window.cmReload();
      } else {
        setRecovering(false);
      }
    });
  });
}

/**
 * A chunk's import for `lazy()`, failing when recovery took its error over.
 * Vite's helper then answers with nothing rather than throwing, and `lazy()`
 * would keep that nothing for good; as a failure it asks again next time,
 * which is what a retry needs. A loader's own `.then(m => ({ default: m.X }))`
 * never sees the nothing: the build wraps the whole loader, that included,
 * in the helper.
 */
function retryable<T>(load: () => Promise<T>): () => Promise<T> {
  return () => {
    const mine = pressing;
    pressed += mine;
    // The question makes a browser give up a dead connection, which a chunk would otherwise wait on for good.
    const asking = setInterval(() => void window.cmBack(), PROBE_MS);
    return load()
      .then(module => (module as T | undefined) ?? Promise.reject(new TypeError('A chunk did not load')))
      .finally(() => {
        clearInterval(asking);
        pressed -= mine;
      });
  };
}

/**
 * A code-split component whose chunk is asked for again after a failure (see
 * retryable): the only way the site makes one, since a plain `lazy()` keeps a
 * failed chunk's nothing for good.
 */
export function lazyChunk<T extends Component<any>>(load: () => Promise<{ default: T }>) {
  return lazy(retryable(load));
}

/** lazyChunk for what the page shows unasked: losing it never reloads the page under someone at work on it. */
export function lazyAside<T extends Component<any>>(load: () => Promise<{ default: T }>) {
  const asked = retryable(load);
  return lazy(() =>
    asked().catch((error: unknown) => {
      lost = Math.max(0, lost - 1);
      throw error;
    })
  );
}

/**
 * Fetches chunks ahead of need once the browser is idle, so a panel opened
 * after the venue's Wi-Fi drops is already here. Their failures recover
 * nothing: reloading the page under someone at work for a chunk they haven't
 * asked for would cost more than the miss, which the panel's own boundary
 * offers to try again. A chunk asked for meanwhile shares that, for the beat
 * the warming takes.
 */
export function warmChunks(loads: readonly (() => Promise<unknown>)[]): void {
  const idle = window.requestIdleCallback ?? ((run: () => void) => setTimeout(run, 1));
  idle(() => {
    warming += 1;
    void Promise.allSettled(loads.map(load => load())).finally(() => {
      warming -= 1;
    });
  });
}
