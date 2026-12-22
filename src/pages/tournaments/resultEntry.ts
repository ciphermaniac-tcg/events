/**
 * Results on their way from the console. A result sent shows in its row as
 * sent, not as entered, until the server answers (see manageState). One the
 * server did not take stays in its row as not saved, for staff to retry or
 * discard, instead of the row quietly reading Open again. The panel outlives
 * a switch to another division or round, and a re-pair can seat someone else
 * at a table, so each is kept by its match: the round, the table and both
 * players. A result kept for a pairing that has changed shows on no row.
 *
 * Results for one match go to the server one at a time, in the order they
 * were entered, so a later one always lands after an earlier one; one
 * overtaken before its turn is not sent at all.
 *
 * A failed send may still have landed (the answer, not the request, was
 * lost), and the room may have moved on since, so a retry first reads the
 * event again and sends nothing when the result already stands or the
 * table's pairing has changed (see reconcileResult).
 *
 * Each result carries the outcome the console saw standing, and the server
 * refuses one that another device has changed since, so two judges never
 * overwrite each other unseen. After a failure the console reads the event
 * again, and the row names the result now standing (see conflictFor); a
 * retry then sends against that one, on purpose.
 *
 * Back online, a result that never reached the server goes again against
 * what it expected when it was entered, so it never replaces one another
 * device saved meanwhile: that one stays in its row for Retry or Discard.
 */

import { createMemo, createSelector, createSignal } from 'solid-js';
import { latestRound } from '../../../shared/tournament/rounds';
import type { Match, Outcome, Pod, PodCategory, Round } from '../../../shared/tournament/types';
import { t } from '../../lib/i18n';
import type { Manage } from '../../lib/tournament/api';
import { shownOutcome } from '../../lib/tournament/present';
import type { ManageState } from './manageState';

/** A result staff entered for a match: which round's table, and the outcome. */
export interface EnteredResult {
  pod: PodCategory;
  round: number;
  table: number;
  p1: string;
  p2: string | null;
  outcome: Outcome;
  /** What stood when it was entered, as the console saw it (see the reportResult command). */
  expected?: Outcome;
  /** Set when its send got no answer from the server, as when the connection was down. */
  lost?: boolean;
}

/**
 * What a retry finds when it reads the event again: the result already
 * stands (`saved`), the table is no longer paired as it was (`changed`), or
 * it is still to send (`send`).
 */
export type Reconciled = 'saved' | 'changed' | 'send';

type Event = Pick<Manage, 'tournament' | 'pending'>;

/** The outcome standing for the match a result was entered for, in the latest round; null once it is paired anew. */
function standingFor(manage: Event, entered: Omit<EnteredResult, 'outcome'>): Outcome | null {
  const pod = manage.tournament.pods.find(p => p.category === entered.pod);
  const round = latestRound(pod);
  const match =
    round?.number === entered.round
      ? round.matches.find(m => m.table === entered.table && m.p1 === entered.p1 && m.p2 === entered.p2)
      : undefined;
  return pod && round && match ? shownOutcome(match, pod, round, manage.pending).outcome : null;
}

export function reconcileResult(manage: Event, entered: EnteredResult): Reconciled {
  const standing = standingFor(manage, entered);
  if (standing === null) {
    return 'changed';
  }
  return standing === entered.outcome ? 'saved' : 'send';
}

/**
 * Whether no other device's result stands at the table: what stood when the
 * result was entered, or the result itself, or the table is paired anew.
 */
const untouched = (manage: Event, result: EnteredResult) =>
  [result.expected, result.outcome, null].includes(standingFor(manage, result));

export interface ResultEntry {
  /** The result sent for the match and not answered yet. */
  sentFor: (round: Round, match: Match) => Outcome | undefined;
  /** The result the server did not take for the match, until it is retried or discarded. */
  failedFor: (round: Round, match: Match) => Outcome | undefined;
  /** For a result not taken: the result now standing, when another device changed it from the one this one saw. */
  conflictFor: (round: Round, match: Match) => Outcome | undefined;
  /** `expected`: what must stand for it to land, in place of what the console shows now. */
  send: (round: Round, match: Match, outcome: Outcome, expected?: Outcome) => void;
  /** Several results, each sent once the one before is answered, all for the pod they were entered in. */
  sendAll: (round: Round, results: readonly { match: Match; outcome: Outcome }[]) => Promise<void>;
  retry: (round: Round, match: Match) => Promise<void>;
  /** Sends again, one after another, each result that got no answer, as when the connection comes back. */
  resendLost: () => Promise<void>;
  discard: (round: Round, match: Match) => void;
}

type Results<T> = ReadonlyMap<string, T>;

const without = <T>(results: Results<T>, key: string): Results<T> =>
  new Map([...results].filter(([held]) => held !== key));

/**
 * Reads results by match: a row follows only whether its own match has one,
 * so a send or answer draws that row again, not every table in the round.
 * Only a row holding a result reads the whole map.
 */
function createByKey<T>(results: () => Results<T>): (key: string) => T | undefined {
  const has = createSelector(results, (key: string, held: Results<T>) => held.has(key));
  return key => (has(key) ? results().get(key) : undefined);
}

const keyOf = (entered: Omit<EnteredResult, 'outcome'>) =>
  `${entered.pod}|${entered.round}|${entered.table}|${entered.p1}|${entered.p2 ?? ''}`;

/**
 * The latest send or retry for each match. An answer to an earlier one, as a
 * result entered and then cleared before the first answer came back, is
 * left alone: it no longer says what the row should show.
 */
function createTickets() {
  const tickets = new Map<string, number>();
  let issued = 0;
  return {
    ticket: (key: string) => {
      issued += 1;
      tickets.set(key, issued);
      return issued;
    },
    latest: (key: string, mine: number) => tickets.get(key) === mine
  };
}

/**
 * Each match's sends, one after another: the last one queued, for the next
 * to wait on, answering with the result it landed, if it landed one. A
 * result entered while an earlier one was on its way expects that one.
 * Once a match's last send is answered it is forgotten, so a later result
 * expects what the console shows then, never a send it has read past.
 */
function createQueues() {
  const queues = new Map<string, Promise<Outcome | undefined>>();
  return {
    after: (key: string, send: (landed: Outcome | undefined) => Promise<Outcome | undefined>) => {
      const turn = (queues.get(key) ?? Promise.resolve(undefined)).then(send);
      queues.set(key, turn);
      void turn.then(() => {
        if (queues.get(key) === turn) {
          queues.delete(key);
        }
      });
      return turn;
    },
    /** The match's last send, settled once it is answered. */
    last: (key: string) => queues.get(key)
  };
}

/** Back online: one read for every result that got no answer, then each in turn (see retry). */
async function resendAll(
  state: ManageState,
  failed: Results<EnteredResult>,
  retry: (key: string, read: Promise<boolean>, untouchedOnly: boolean) => Promise<unknown>,
  sent: (key: string) => Promise<unknown> | undefined
) {
  const lost = [...failed].filter(([, result]) => result.lost);
  if (lost.length === 0) {
    return;
  }
  const read = state.load();
  for (const [key] of lost) {
    await retry(key, read, true);
    await sent(key);
  }
}

export function createResultEntry(state: () => ManageState, pod: () => Pod): ResultEntry {
  const [sent, setSent] = createSignal<Results<Outcome>>(new Map());
  /** Each failed result with the match it was entered for, which a retry sends it for again. */
  const [failed, setFailed] = createSignal<Results<EnteredResult>>(new Map());
  const [sentAt, failedAt] = [createByKey(sent), createByKey(failed)];
  // The division alone, which a result leaves as it was, so a row's result does not follow every change to the pod.
  const category = createMemo(() => pod().category);
  const at = (round: Round, match: Match) => {
    const { table, p1, p2 } = match;
    return { pod: category(), round: round.number, table, p1, p2 };
  };
  /** The result with what must stand for it: `expected`, or what stands in the console's copy now. */
  const entered = (round: Round, match: Match, outcome: Outcome, expected?: Outcome): EnteredResult => {
    const key = at(round, match);
    return { ...key, outcome, expected: expected ?? standingNow(key) };
  };
  const standingNow = (key: Omit<EnteredResult, 'outcome'>) => {
    const data = state().data();
    return (data && standingFor(data, key)) ?? undefined;
  };
  const matchKey = (round: Round, match: Match) => keyOf(at(round, match));
  const hold = (key: string, outcome: Outcome) => setSent(results => new Map(results).set(key, outcome));
  const fail = (result: EnteredResult) => setFailed(results => new Map(results).set(keyOf(result), result));
  const { ticket, latest } = createTickets();
  const queues = createQueues();

  /** Sends the result once every earlier send for its match has been answered, unless a newer one came first. */
  function sendEntered(result: EnteredResult): Promise<unknown> {
    const key = keyOf(result);
    const mine = ticket(key);
    const { pod: category, lost: _lost, ...command } = result;
    setFailed(results => without(results, key));
    hold(key, result.outcome);
    return queues.after(key, async landed => {
      if (!latest(key, mine)) {
        return landed;
      }
      const expected = landed ?? result.expected;
      const ok = await state().deliver(
        { type: 'reportResult', pod: category, ...command, expected },
        now => standingFor(now, result) === result.outcome
      );
      if (latest(key, mine)) {
        setSent(results => without(results, key));
        afterSend({ ...result, expected }, ok);
      }
      return ok ? result.outcome : landed;
    });
  }

  /** A result not taken stays in its row, with what it expected, and the event is read again to show what stands now. */
  function afterSend(result: EnteredResult, ok: boolean | null) {
    if (!ok) {
      fail({ ...result, lost: ok === null });
      void state().load();
    }
  }

  /** What a retry does once it has read the event (see reconcileResult); null when the read failed. */
  function afterRead(result: EnteredResult, found: Reconciled | null) {
    if (found === 'send') {
      // Sent against what stands now: a retry after another device's change is meant to replace it.
      void sendEntered({ ...result, expected: standingNow(result) });
    } else if (found === 'changed') {
      state().fail(t('Table {table} has changed since; enter its result again.', { table: result.table }));
    } else if (found === 'saved') {
      state().clearError();
    } else {
      fail(result);
    }
  }

  /**
   * Reads the event again, or takes `read` begun for several, then sends the
   * failed result, for the match it was entered for, only if it is still to
   * send. `untouchedOnly`: kept as not saved if another device changed it since.
   */
  async function retry(key: string, read?: Promise<boolean>, untouchedOnly = false) {
    const result = failed().get(key);
    if (!result) {
      return;
    }
    const mine = ticket(key);
    setFailed(results => without(results, key));
    hold(key, result.outcome);
    const loaded = await (read ?? state().load());
    // Something newer was entered for the match while the event was read: that stands.
    if (!latest(key, mine)) {
      return;
    }
    setSent(results => without(results, key));
    const manage = state().data();
    const replace = loaded && manage && (!untouchedOnly || untouched(manage, result));
    afterRead(result, replace ? reconcileResult(manage, result) : null);
  }

  return {
    sentFor: (round, match) => sentAt(matchKey(round, match)),
    failedFor: (round, match) => failedAt(matchKey(round, match))?.outcome,
    conflictFor: (round, match) => {
      const result = failedAt(matchKey(round, match));
      const standing = result && standingNow(result);
      return standing && standing !== result.expected && standing !== result.outcome ? standing : undefined;
    },
    send: (round, match, outcome, expected) => void sendEntered(entered(round, match, outcome, expected)),
    // Sent at once, many results race for the event's one version and can run out of tries.
    sendAll: async (round, results) => {
      for (const result of results.map(each => entered(round, each.match, each.outcome))) {
        await sendEntered(result);
      }
    },
    retry: (round, match) => retry(matchKey(round, match)),
    resendLost: () => resendAll(state(), failed(), retry, queues.last),
    discard: (round, match) => setFailed(results => without(results, matchKey(round, match)))
  };
}
