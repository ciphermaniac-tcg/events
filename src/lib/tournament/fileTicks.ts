/**
 * The beat a linked .tdf is read on.
 *
 * At an event TOM is the window in front, so the console is hidden or covered
 * for most of the day, and a browser stretches a hidden page's timers to one
 * wake-up a minute once it has been hidden for five. A dedicated worker's
 * timers are not stretched, so the beat comes from one as messages, which the
 * page takes at once. A look at a file that has not changed costs well under
 * a millisecond, so a hidden page looks as often as one in view.
 */

const WORKER = 'setInterval(()=>postMessage(0),2e3)';

/** Runs `tick` every two seconds, and the moment the page is back in view, until the returned stop is called. */
export function fileTicks(tick: () => void): () => void {
  const url = URL.createObjectURL(new Blob([WORKER], { type: 'text/javascript' }));
  const worker = new Worker(url);
  worker.onmessage = tick;
  const shown = () => document.hidden || tick();
  document.addEventListener('visibilitychange', shown);
  return () => {
    document.removeEventListener('visibilitychange', shown);
    worker.terminate();
    URL.revokeObjectURL(url);
  };
}
