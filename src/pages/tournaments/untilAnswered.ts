/**
 * Asking again over a bad signal: a lookup, a claim or a report whose answer
 * never came is sent again, by itself, while the tap still shows as on its
 * way. Only for one that can change nothing the event has moved past, since
 * the first may have landed: what the player asked for then may not be what
 * they want now. It ends with the page it was tapped on.
 */

import { onCleanup } from 'solid-js';
import { ApiError } from '../../lib/tournament/api';

/** How long after the tap it may still be sent: an answer is waited for 15 s at most, so it is over within a minute. */
const SEND_MS = 45_000;

/** No answer, or only that the site is failing: the write may have landed all the same. */
const unanswered = (err: unknown): boolean =>
  err instanceof ApiError ? err.status === 0 || err.status >= 500 : (err as Error).name === 'TimeoutError';

/** A page's own sender. It stops once `over`: what was asked for has been answered some other way, or replaced. */
export function createSender() {
  let left = false;
  onCleanup(() => {
    left = true;
  });
  return async <T>(send: () => Promise<T>, over?: () => boolean): Promise<T> => {
    const until = Date.now() + SEND_MS;
    for (let wait = 1000; ; wait = Math.min(wait * 2, 4000)) {
      try {
        return await send();
      } catch (err) {
        if (!unanswered(err) || Date.now() + wait > until) {
          throw err;
        }
        await new Promise(resolve => {
          setTimeout(resolve, wait);
        });
        // A phone that slept wakes long after the wait was meant to end.
        if (left || Date.now() > until || over?.()) {
          throw err;
        }
      }
    }
  };
}
