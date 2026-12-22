/**
 * What a big table's rows read, held still across polls: a row hears of its
 * own changes and of nothing else.
 *
 * Run by share.test.ts under the browser build of solid-js, the one the site
 * ships; the server build the test runner resolves never runs an effect again.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createEffect, createRoot, createSignal } from 'solid-js';

import type { PlayerReport } from '../../shared/tournament/reports.ts';
import type { Match } from '../../shared/tournament/types.ts';
import { staffReport } from '../../src/lib/tournament/staff.ts';
import { createPlayerReads, createSteady, createSteadyBy } from '../../src/lib/tournament/share.ts';

test('a key is heard of when its own value changes, and not when another’s does', () => {
  const [names, setNames] = createSignal(
    new Map([
      ['a', 'Ana'],
      ['b', 'Bo']
    ])
  );
  const heard: string[] = [];
  const dispose = createRoot(end => {
    const nameOf = createSteadyBy(names, (now, id) => now.get(id));
    for (const id of ['a', 'b']) {
      createEffect(() => heard.push(`${id}:${nameOf(id)}`));
    }
    return end;
  });
  setNames(
    new Map([
      ['a', 'Ana'],
      ['b', 'Bea']
    ])
  );
  assert.deepEqual(heard, ['a:Ana', 'b:Bo', 'b:Bea']);
  setNames(new Map([['a', 'Ana']]));
  assert.equal(heard.at(-1), 'b:undefined');
  dispose();
});

test('a row reads its player’s name, deck and list, and which player is the viewer', () => {
  const [event, setEvent] = createSignal({
    names: new Map([['a', 'Ana']]),
    decks: {} as Record<string, string>,
    listed: new Set<string>()
  });
  const drawn: string[] = [];
  const dispose = createRoot(end => {
    const reads = createPlayerReads({
      get names() {
        return event().names;
      },
      get decks() {
        return event().decks;
      },
      get listed() {
        return event().listed;
      },
      me: 'a'
    });
    for (const id of ['a', 'b']) {
      createEffect(() =>
        drawn.push([reads.nameOf(id), reads.deckOf(id), reads.isListed(id), id === reads.me()].join(' '))
      );
    }
    return end;
  });
  assert.deepEqual(drawn, ['Ana  false true', 'b  false false']);
  drawn.length = 0;
  setEvent({ names: new Map([['a', 'Ana']]), decks: { a: 'Gardevoir' }, listed: new Set() });
  assert.deepEqual(drawn, ['Ana Gardevoir false true']);
  drawn.length = 0;
  setEvent({ names: new Map([['a', 'Ana']]), decks: { a: 'Gardevoir' }, listed: new Set(['b']) });
  assert.deepEqual(drawn, ['b  true false']);
  dispose();
});

test('a value made anew that says the same is not heard of', () => {
  const [rows, setRows] = createSignal({ a: { wins: 1 } });
  let heard = 0;
  const dispose = createRoot(end => {
    const rowOf = createSteadyBy(rows, now => now.a);
    createEffect(() => {
      rowOf('a');
      heard += 1;
    });
    return end;
  });
  setRows({ a: { wins: 1 } });
  assert.equal(heard, 1);
  setRows({ a: { wins: 2 } });
  assert.equal(heard, 2);
  dispose();
});

test('a row hears of a report whose tags alone changed, as when it changes hands between two namesakes', () => {
  const names = new Map([
    ['a', 'Sam Lee'],
    ['b', 'Sam Lee']
  ]);
  const report = { by: 'a', outcome: 'p1' } as PlayerReport;
  const seen = (p1: string, p2: string) =>
    staffReport([report], { table: 1, p1, p2, outcome: 'pending' } as Match, names);
  const [staff, setStaff] = createSignal(seen('a', 'b'));
  const tags: unknown[] = [];
  const dispose = createRoot(end => {
    const staffOf = createSteadyBy(staff, now => now);
    createEffect(() => tags.push(staffOf('1')?.tags));
    return end;
  });
  setStaff(seen('b', 'a'));
  assert.equal(tags.length, 2);
  dispose();
});

test('a steady reading, a function included, is heard of only when it gives another value', () => {
  const [at, setAt] = createSignal(1);
  const report = () => 'sent';
  const heard: unknown[] = [];
  const dispose = createRoot(end => {
    const late = createSteady(() => at() > 2);
    const onReport = createSteady(() => (at() > 2 ? undefined : report));
    createEffect(() => heard.push(late()));
    createEffect(() => heard.push(onReport()));
    return end;
  });
  setAt(2);
  assert.deepEqual(heard, [false, report]);
  setAt(3);
  assert.deepEqual(heard, [false, report, true, undefined]);
  dispose();
});
