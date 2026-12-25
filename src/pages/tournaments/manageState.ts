/**
 * The organizer console's copy of the event, and the one way it changes: an
 * action is sent, and the server's answer replaces the copy. Nothing is
 * applied optimistically, because the server may pair differently or refuse,
 * and a console that shows what did not happen is worse than a short wait.
 * A result on its way is drawn in its row as sent, not as entered (see
 * RoundPanel), and stays in its row as not saved if the server refuses it
 * (see resultEntry).
 */

import { createSignal } from 'solid-js';
import type { Command } from '../../../shared/tournament/commands';
import { ApiError, errorText, fetchManage, type Manage, sendCommand } from '../../lib/tournament/api';
import { announceChange } from '../../lib/tournament/changes';
import { EMPTY_LIVE_DATA, type LiveData, liveFailure } from '../../lib/tournament/liveData';
import { shared } from '../../lib/tournament/share';

/** Whether a request's effect shows in a copy of the event: what tells a lost answer from a request that never arrived. */
type Unanswered = (event: Manage) => boolean;

export interface ManageState {
  data: () => Manage | null;
  loadError: () => ApiError | null;
  error: () => string | null;
  busy: () => boolean;
  freshness: () => LiveData;
  /** Reads the event again; whether the read went through. */
  load: () => Promise<boolean>;
  /** Runs a request that answers with the event, and takes its answer. */
  run: (request: () => Promise<Manage>) => Promise<boolean>;
  /** Takes a copy of the event the page got another way, as a TOM sync's answer. */
  take: (next: Manage) => void;
  /** Waits on a request that changes something beside the event, and shows why if it fails; whether it went through. */
  act: (request: Promise<unknown>) => Promise<boolean>;
  /** `shows`: what says it landed after all, when its answer was lost; without one it counts as failed. */
  send: (command: Command, shows?: Unanswered) => Promise<boolean>;
  /**
   * As send, but null when it can go again: no answer came, as when the
   * connection is down, or the site was too busy. A list of results is taken whole or not at all.
   */
  deliver: (command: Command | readonly Command[], shows?: Unanswered) => Promise<boolean | null>;
  /** Shows why something the console tried did not happen, where no request failed to say so. */
  fail: (message: string) => void;
  clearError: () => void;
}

export function createManage(code: () => string): ManageState {
  const [data, setData] = createSignal<Manage | null>(null);
  const [loadError, setLoadError] = createSignal<ApiError | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  // A count, since results go out one after another without waiting: busy until the last one answers.
  const [sending, setSending] = createSignal(0);
  const busy = () => sending() > 0;
  /** What would show that the error now on screen is no longer true. */
  let unanswered: Unanswered | undefined;
  const [freshness, setFreshness] = createSignal<LiveData>(EMPTY_LIVE_DATA);

  /** Says why something did not happen, or nothing, until something else is said or `shows` finds it did. */
  function say(message: string | null, shows?: Unanswered) {
    unanswered = shows;
    setError(message);
  }

  /**
   * Takes a copy unless it is older than the one shown. A refresh can land
   * after a command sent later, and would otherwise hide a result just saved.
   * What the copy leaves as it was stays the same objects (see share.ts), so
   * only the rows that changed are drawn again.
   */
  function take(next: Manage) {
    setFreshness({ checkedAt: Date.now(), failure: null });
    setLoadError(null);
    const shown = data();
    if (!shown || shown.code !== next.code || next.version >= shown.version) {
      setData(shared(shown, next));
    }
    if (shown?.code === next.code && next.version > shown.version) {
      // A big screen open in another tab looks again now rather than at its next poll.
      announceChange(next.code, next.version);
    }
    const now = data();
    // The request the console last said got no answer landed after all.
    if (now && unanswered?.(now)) {
      say(null);
    }
  }

  async function load(): Promise<boolean> {
    if (!data()) {
      setLoadError(null);
    }
    try {
      const shown = data();
      const next = await fetchManage(code(), shown?.code === code() ? shown.version : undefined);
      if (next) {
        take(next);
      }
      setFreshness({ checkedAt: Date.now(), failure: null });
      setLoadError(null);
      return true;
    } catch (err) {
      setFreshness(data => ({ ...data, failure: liveFailure(err) }));
      setLoadError(err instanceof ApiError ? err : new ApiError(String(err), 0));
      return false;
    }
  }

  /**
   * Whether the request went through: null when it failed without the server
   * answering, or too busy to take it (409), as when many results arrive at
   * once, and the event, read again at once, does not show it (`shows`).
   */
  async function attempt(request: Promise<unknown>, shows?: Unanswered): Promise<boolean | null> {
    setSending(count => count + 1);
    say(null);
    try {
      await request;
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status > 0 && err.status !== 409) {
        say(errorText(err));
        return false;
      }
      // Said only once the event has been read again, so one that landed neither shows a failure nor hides another's.
      const read = await load();
      const now = data();
      if (read && now && shows?.(now)) {
        return true;
      }
      say(errorText(err), shows);
      return null;
    } finally {
      setSending(count => count - 1);
    }
  }

  const act = (request: Promise<unknown>) => attempt(request).then(Boolean);
  const deliver = (command: Command | readonly Command[], shows?: Unanswered) =>
    attempt(sendCommand(code(), command).then(take), shows);

  return {
    data,
    loadError,
    error,
    busy,
    freshness,
    load,
    // Started inside a promise, so a request that throws before it sends still shows why.
    run: request => act(Promise.resolve().then(request).then(take)),
    take,
    act,
    send: (command, shows) => deliver(command, shows).then(Boolean),
    deliver,
    fail: message => say(message),
    clearError: () => say(null)
  };
}
