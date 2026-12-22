/** A control waiting on what it sent: busy until the answer, deaf to a second press, and never left without the focus. */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';

import { hold } from '../../src/pages/tournaments/waiting.ts';
import { deferred } from '../__utils__/deferred.ts';

const body = {};
const page: { body: object; activeElement: object } = { body, activeElement: body };

/** As much of a button as `hold` touches. */
function button() {
  const control = {
    ariaBusy: null as string | null,
    ariaDisabled: null as string | null,
    onclick: null as ((event: Event) => void) | null,
    focus: () => {
      page.activeElement = control;
    }
  };
  return control;
}
const held = (control: object, ask: () => unknown) => hold(control as HTMLElement, ask);

beforeEach(() => {
  page.activeElement = body;
  Object.defineProperty(globalThis, 'document', { configurable: true, value: page });
});
afterEach(() => {
  Reflect.deleteProperty(globalThis, 'document');
});

test('a held control is busy until its answer, and a press meanwhile asks for nothing', async () => {
  const control = button();
  const answer = deferred<string>();
  const first = held(control, () => answer.promise);
  assert.deepEqual([control.ariaBusy, control.ariaDisabled], ['true', 'true']);
  const press = new Event('click', { cancelable: true });
  control.onclick?.(press);
  // Neither a handler nor a form's own sending gets it.
  assert.deepEqual([press.cancelBubble, press.defaultPrevented], [true, true]);
  answer.resolve('saved');
  assert.equal(await first, 'saved');
  assert.deepEqual([control.ariaBusy, control.ariaDisabled], [null, null]);
  assert.equal(control.onclick, null);
});

test('a refusal frees the control, which takes back a focus left on nothing', async () => {
  const control = button();
  await assert.rejects(held(control, () => Promise.reject(new Error('refused'))));
  assert.equal(control.ariaBusy, null);
  assert.equal(page.activeElement, control);
});

test('a focus that moved on meanwhile stays where it went', async () => {
  const field = {};
  await held(button(), () => {
    page.activeElement = field;
  });
  assert.equal(page.activeElement, field);
});
