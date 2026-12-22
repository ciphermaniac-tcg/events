/**
 * Keeping what did not change. Every poll and every answer hands the pages a
 * whole new copy of the event, and a list drawn from it keeps a row only
 * while the row's object is the same one: a new copy made every table and
 * every player a new row, rebuilt from nothing, whatever had changed. So a
 * new copy is laid over the one shown, and each part that says the same as
 * before is the old part again. One result in a round of 250 tables is then
 * one new row.
 */

import { type Accessor, createComputed, createSignal, type Signal, untrack } from 'solid-js';

type Box = Record<string, unknown>;

const isBox = (value: unknown): value is Box => typeof value === 'object' && value !== null;

/**
 * `after`, with every part that says what its counterpart in `before` said being that counterpart. Lists pair up by
 * position: results change a match in place, and new players and rounds join at the end. A changed record keeps
 * `after`'s key order, as the server sent it.
 */
export function shared<T>(before: unknown, after: T): T {
  if (before === after || !isBox(before) || !isBox(after) || Array.isArray(before) !== Array.isArray(after)) {
    return after;
  }
  const entries = Object.entries(after).map(([key, value]) => [key, shared(before[key], value)] as const);
  if (
    entries.length === Object.keys(before).length &&
    entries.every(([key, value]) => Object.hasOwn(before, key) && value === before[key])
  ) {
    return before as T;
  }
  return (Array.isArray(after) ? entries.map(entry => entry[1]) : Object.fromEntries(entries)) as T;
}

// What the rows of a big table read, held still. A memo of the event that comes out the same still has Solid check
// each effect behind it, 13,000 of them for one result at a 256-player event. A signal written only when its value
// changes stops that at the table, so a row hears of its own changes and of nothing else.

/** `read`, heard of only when it gives another value. */
export function createSteady<T>(read: () => T): Accessor<T> {
  const [held, hold] = createSignal<T>();
  createComputed(() => hold(read));
  return held as Accessor<T>;
}

const equals = (before: unknown, after: unknown) => JSON.stringify(before) === JSON.stringify(after);

/** What `at` finds in `source` for each key asked for, each key heard of only when its own value says something else. */
export function createSteadyBy<S, T>(source: () => S, at: (source: S, key: string) => T): (key: string) => T {
  const held = new Map<string, Signal<T>>();
  createComputed(() => {
    const now = source();
    held.forEach(([, hold], key) => hold(() => at(now, key)));
  });
  return key => {
    if (!held.has(key)) {
      held.set(key, createSignal(at(untrack(source), key), { equals }));
    }
    return held.get(key)?.[0]() as T;
  };
}

/** What a row of either table reads of a player. */
export function createPlayerReads(props: {
  names: Map<string, string>;
  decks: Record<string, string>;
  listed?: ReadonlySet<string>;
  me?: string | null;
}) {
  return {
    me: createSteady(() => props.me),
    nameOf: createSteadyBy(
      () => props.names,
      (names, id) => names.get(id) ?? id
    ),
    deckOf: createSteadyBy(
      () => props.decks,
      (decks, id): string | undefined => decks[id]
    ),
    isListed: createSteadyBy(
      () => props.listed,
      (listed, id) => listed?.has(id)
    )
  };
}
