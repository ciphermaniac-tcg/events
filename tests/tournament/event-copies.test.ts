/**
 * The copy of an event a device keeps for a load with no signal: the
 * public's copy only, never an older one over a newer, three events at most,
 * each dropped a day after it finishes.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { emptyTournament } from '../../shared/tournament/create.ts';
import { DAY_MS } from '../../shared/tournament/limits.ts';
import { DEFAULT_SETTINGS, type TournamentView } from '../../shared/tournament/view.ts';
import { keepEventCopy, readEventCopy } from '../../src/lib/tournament/eventCopies.ts';

const view = (code: string, version: number, extra: Partial<TournamentView> = {}): TournamentView => ({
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
  viewer: { role: null, me: 'k1', via: 'pop', signedIn: true },
  ...extra
});

test('keeps the public copy without who was viewing, and never an older one over a newer', () => {
  keepEventCopy(view('AAAAAA', 5), 1000);
  const kept = readEventCopy('AAAAAA', 2000);
  assert.equal(kept?.view.version, 5);
  assert.equal(kept?.savedAt, 1000);
  assert.deepEqual(kept?.view.viewer, { role: null, me: null, via: null, signedIn: false });
  keepEventCopy(view('AAAAAA', 4), 3000);
  assert.equal(readEventCopy('AAAAAA', 4000)?.view.version, 5, 'an older copy stays out');
  keepEventCopy(view('AAAAAA', 6), 5000);
  assert.equal(readEventCopy('AAAAAA', 6000)?.view.version, 6);
});

test('a staff copy is never kept: it holds what the public does not see', () => {
  keepEventCopy(view('BBBBBB', 1, { viewer: { role: 'staff', me: null, via: null, signedIn: true } }), 0);
  assert.equal(readEventCopy('BBBBBB', 0), null);
});

test('keeps three events at most, and drops one a day after it finishes', () => {
  for (const [i, code] of ['CCCCC1', 'CCCCC2', 'CCCCC3', 'CCCCC4'].entries()) {
    keepEventCopy(view(code, 1), i);
  }
  assert.equal(readEventCopy('CCCCC1', 10), null, 'the oldest goes');
  assert.equal(readEventCopy('CCCCC4', 10)?.view.code, 'CCCCC4');
  keepEventCopy(view('DDDDDD', 1, { settings: { ...DEFAULT_SETTINGS, finished: true } }), 0);
  assert.ok(readEventCopy('DDDDDD', DAY_MS));
  assert.equal(readEventCopy('DDDDDD', DAY_MS + 1), null);
  assert.equal(readEventCopy('DDDDDD', 0), null, 'and stays dropped');
});

test('a page never writes its copy over a newer one another tab kept since', t => {
  const stored = new Map<string, string>();
  Object.assign(globalThis, {
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key)
    }
  });
  t.after(() => Reflect.deleteProperty(globalThis, 'localStorage'));
  keepEventCopy(view('EEEEEE', 5), 1000);
  const otherTab = JSON.stringify({ view: view('EEEEEE', 7), savedAt: 2000 });
  stored.set('cm-event-copy:EEEEEE', otherTab);
  keepEventCopy(view('EEEEEE', 5), 3000);
  assert.equal(stored.get('cm-event-copy:EEEEEE'), otherTab);
});

test('a copy storage has no room for is still the one read, not the older one there', t => {
  const stored = new Map<string, string>();
  let full = false;
  Object.assign(globalThis, {
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (full) {
          throw new Error('QuotaExceededError');
        }
        stored.set(key, value);
      },
      removeItem: (key: string) => stored.delete(key)
    }
  });
  t.after(() => Reflect.deleteProperty(globalThis, 'localStorage'));
  keepEventCopy(view('FFFFFF', 2), 1000);
  full = true;
  keepEventCopy(view('FFFFFF', 3), 2000);
  assert.equal(readEventCopy('FFFFFF', 3000)?.view.version, 3);
});
