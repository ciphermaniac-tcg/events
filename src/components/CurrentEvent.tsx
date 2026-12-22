/**
 * The row under the site's head that leads back to the event someone is at
 * right now (see lib/tournament/currentEvent.ts): their table and opponent,
 * or for one they run, how many tables are still playing. Signed in, the
 * events come from the account's History; signed out, from the events this
 * device said who it was at. Each is read from its public copy, again as the
 * tab comes back into view or the page changes, at most every half minute.
 * The row stays off the page it leads to, and off the Playing tab, which
 * already leads with the match.
 */

import { A, useLocation } from '@solidjs/router';
import { createEffect, createMemo, createResource, createSignal, on, onCleanup, Show, untrack } from 'solid-js';
import { Icon } from '@ciphermaniac/design/components/Icon';
import type { PublishedView } from '../../shared/tournament/view';
import { ApiError, fetchHistory, fetchPublished, fetchView } from '../lib/tournament/api';
import { accountList } from '../lib/tournament/accountMemory';
import {
  browserMemoryKeys,
  forgetBrowserMemory,
  keepBrowserMemory,
  readBrowserMemory
} from '../lib/tournament/browserMemory';
import {
  type Candidate,
  candidatesOf,
  type CurrentRow,
  localDay,
  pastEvent,
  rowFor
} from '../lib/tournament/currentEvent';
import { latestValue } from '../lib/resource';

const DEVICE = /^cm-tournament-me:/;
const KEPT = 'cm-current-event';
const AGAIN_MS = 30_000;

/** The events this device said who it was at, as their players. */
function deviceCandidates(): Candidate[] {
  return browserMemoryKeys(DEVICE).flatMap(name => {
    const key = readBrowserMemory(name, true);
    return key ? [{ code: name.slice(name.indexOf(':') + 1), key }] : [];
  });
}

/** The event's copy; 'gone' when the event no longer exists. */
async function copyOf(code: string): Promise<PublishedView | 'gone' | null> {
  const published = await fetchPublished(code).catch(() => null);
  return (
    published ??
    fetchView(code).catch((err: unknown) => (err instanceof ApiError && err.status === 404 ? 'gone' : null))
  );
}

/** The first candidate that counts now; a device lets go of an event deleted, or ended a day ago. */
async function firstRow(candidates: Candidate[], device: boolean): Promise<CurrentRow | null> {
  const now = new Date();
  for (const candidate of candidates) {
    const read = await copyOf(candidate.code);
    const view = read === 'gone' ? null : read;
    if (device && (read === 'gone' || (view && pastEvent(view, now.getTime())))) {
      keepBrowserMemory(`cm-tournament-me:${candidate.code}`, null, true);
    }
    const row = view ? rowFor(candidate, view, now) : null;
    if (row) {
      return row;
    }
  }
  return null;
}

function readKept(owner: string): CurrentRow | null {
  try {
    const kept = JSON.parse(readBrowserMemory(KEPT) ?? 'null') as { owner: string; row: CurrentRow | null } | null;
    return kept?.owner === owner ? kept.row : null;
  } catch {
    return null;
  }
}

/**
 * Calls `again` as the page changes or the tab comes back into view, at most
 * every half minute.
 */
function useAgain(again: () => void): void {
  const location = useLocation();
  let last = Date.now();
  const maybe = () => {
    if (Date.now() - last >= AGAIN_MS) {
      last = Date.now();
      again();
    }
  };
  createEffect(on(() => location.pathname, maybe, { defer: true }));
  const visible = () => document.visibilityState === 'visible' && maybe();
  document.addEventListener('visibilitychange', visible);
  onCleanup(() => document.removeEventListener('visibilitychange', visible));
}

/** Takes in another tab's change to who this device is at an event, which this tab's memory still holds. */
function useOtherTabs(changed: () => void): void {
  const synced = ({ key, newValue }: StorageEvent) => {
    if (key === null) {
      forgetBrowserMemory(DEVICE);
    } else if (DEVICE.test(key)) {
      keepBrowserMemory(key, newValue, true);
    } else {
      return;
    }
    changed();
  };
  window.addEventListener('storage', synced);
  onCleanup(() => window.removeEventListener('storage', synced));
}

/** Whether the row stays off this page: the one it leads to, or the Playing tab, which leads with the match. */
function offHere(row: CurrentRow, at: { path: string; tab: unknown; signedIn: boolean }): boolean {
  const here = at.path.toUpperCase();
  const playingTab = at.signedIn && here === '/' && at.tab !== 'organizing';
  return here === row.href.toUpperCase() || (playingTab && row.href.startsWith('/t/'));
}

/** `account`: the signed-in account's id, or null for the device's own events. */
export function CurrentEvent(props: { account: string | null }) {
  const location = useLocation();
  const account = untrack(() => props.account);
  const [tick, setTick] = createSignal(0);
  useOtherTabs(() => setTick(n => n + 1));
  const [history, actions] = account ? accountList('history', account, fetchHistory) : [null, null];
  // Signed out, the device may say who it is at another event on any page.
  const device = createMemo(on([() => location.pathname, tick], deviceCandidates));
  const candidates = () =>
    account ? candidatesOf((history && latestValue(history)) ?? { entries: [] }, localDay(new Date())) : device();
  // On the page of the only event it could lead to, the row is off and the page reads the event itself.
  const elsewhere = () =>
    candidates().some(({ code, key }) => key === null || location.pathname.toUpperCase() !== `/T/${code}`);
  // As text, so an unchanged list reads nothing again.
  const asked = () => elsewhere() && JSON.stringify([candidates(), tick()]);
  const [row] = createResource(
    asked,
    async () => {
      const found = await firstRow(untrack(candidates), !account);
      keepBrowserMemory(KEPT, JSON.stringify({ owner: account ?? '', row: found }));
      return found;
    },
    { initialValue: readKept(account ?? '') }
  );
  useAgain(() => {
    void actions?.refetch();
    setTick(n => n + 1);
  });
  const shown = () => {
    const found = latestValue(row);
    const at = { path: location.pathname, tab: location.query.tab, signedIn: account !== null };
    return found && !offHere(found, at) ? found : undefined;
  };
  return (
    <Show when={shown()}>
      {found => (
        <div class='current-event'>
          <A href={found().href}>
            <span class='current-event-text'>
              <strong>{found().title}</strong>
              <span class='muted'>{found().detail}</span>
            </span>
            <Icon name='chevron-right' />
          </A>
        </div>
      )}
    </Show>
  );
}
