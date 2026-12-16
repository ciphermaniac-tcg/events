/**
 * The linked .tdf's beat: the same in view or behind TOM, a look the moment
 * the console is back, and nothing once stopped.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { fileTicks } from '../../src/lib/tournament/fileTicks.ts';

test('looks on a worker’s beat, and at once when shown again, until stopped', () => {
  const workers: { onmessage: (() => void) | null; ended: boolean }[] = [];
  class FakeWorker {
    onmessage: (() => void) | null = null;
    ended = false;
    constructor(readonly url: string) {
      workers.push(this);
    }
    terminate() {
      this.ended = true;
    }
  }
  const page = Object.assign(new EventTarget(), { hidden: false });
  const before = { Worker: globalThis.Worker, document: globalThis.document };
  Object.assign(globalThis, { Worker: FakeWorker, document: page });
  const show = (shown: boolean) => {
    page.hidden = !shown;
    page.dispatchEvent(new Event('visibilitychange'));
  };
  try {
    let looks = 0;
    const stop = fileTicks(() => (looks += 1));
    assert.equal(looks, 0, 'the first look is the link’s own');
    workers[0]?.onmessage?.();
    assert.equal(looks, 1);
    show(false);
    assert.equal(looks, 1, 'hiding is no reason to look');
    workers[0]?.onmessage?.();
    assert.equal(looks, 2, 'a hidden page looks on the beat all the same');
    show(true);
    assert.equal(looks, 3, 'back in view looks at once');
    stop();
    assert.ok(workers[0]?.ended);
    show(true);
    assert.equal(looks, 3, 'a stopped beat hears nothing more');
  } finally {
    Object.assign(globalThis, before);
  }
});
