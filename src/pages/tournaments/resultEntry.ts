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
 * None goes again by itself. One whose answer was lost may have landed and been
 * cleared by another judge since, and a cleared table reads the same as one it
 * never reached, so it waits in its row until the event shows it stands or staff
 * press Retry or Discard.
 */

import { batch, createMemo, createSelector, createSignal } from 'solid-js';
import { latestRound } from '../../../shared/tournament/rounds';
import type { Match, Outcome, Pod, PodCategory, Round } from '../../../shared/tournament/types';
import { t } from '../../lib/i18n';
import { keepBrowserMemory, readBrowserMemory } from '../../lib/tournament/browserMemory';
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
}

/**
 * What the event, read again, says of a result not saved: it stands (`saved`),
 * the table is no longer paired as it was or its round is over (`changed`), or
 * it is still to send (`send`).
 */
export type Reconciled = 'saved' | 'changed' | 'send';

type Event = Pick<Manage, 'tournament' | 'pending'>;

const podIn = (manage: Event, category: PodCategory) => manage.tournament.pods.find(p => p.category === category);

type Entered = Omit<EnteredResult, 'outcome'>;

/** The outcome standing for the match a result was entered for, in its own round; undefined once it is paired anew. */
function standingFor(manage: Event, entered: Entered): Outcome | undefined {
  const pod = podIn(manage, entered.pod);
  const round = pod?.rounds.find(r => r.number === entered.round);
  const match = round?.matches.find(m => m.table === entered.table && m.p1 === entered.p1 && m.p2 === entered.p2);
  return pod && round && match ? shownOutcome(match, pod, round, manage.pending).outcome : undefined;
}

/** Sends results as one command, or as a list the server takes whole or not at all. */
function deliver(state: ManageState, results: readonly EnteredResult[]): Promise<boolean | null> {
  const commands = results.map(result => ({ type: 'reportResult' as const, ...result }));
  return state.deliver(commands.length > 1 ? commands : commands[0]!, now =>
    results.every(result => standingFor(now, result) === result.outcome)
  );
}

export function reconcileResult(manage: Event, entered: EnteredResult): Reconciled {
  const standing = standingFor(manage, entered);
  if (standing === entered.outcome) {
    return 'saved';
  }
  const current = latestRound(podIn(manage, entered.pod))?.number === entered.round;
  return standing && current ? 'send' : 'changed';
}

export interface ResultEntry {
  /** The result sent for the match and not answered yet. */
  sentFor: (round: Round, match: Match) => Outcome | undefined;
  /** The result the server did not take for the match, until it is retried or discarded. */
  failedFor: (round: Round, match: Match) => Outcome | undefined;
  /** For a result not taken: the result now standing, when another device changed it from the one this one saw. */
  conflictFor: (round: Round, match: Match) => Outcome | undefined;
  /** `expected`: what must stand for it to land, in place of what the console shows now. */
  send: (round: Round, match: Match, outcome: Outcome, expected?: Outcome) => void;
  /** Several results in one request, all for the pod they were entered in; one after another if the server refuses it. */
  sendAll: (round: Round, results: readonly { match: Match; outcome: Outcome }[]) => Promise<void>;
  retry: (round: Round, match: Match) => Promise<void>;
  /**
   * After a good look at the event: lets go of each result not saved that
   * stands after all, and of each it finds changed, saying so (see Reconciled).
   */
  settle: () => void;
  discard: (round: Round, match: Match) => void;
}

/** The console's one ResultEntry, made by the first Pairings to open and kept while the console is, for the pod it shows. */
export interface HeldEntry {
  pod: () => Pod | undefined;
  entry?: ResultEntry;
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

const keyOf = (entered: Entered) =>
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
    }
  };
}

/**
 * The results on their way and those not saved, by match, kept in this tab
 * under `key` so a reload does not lose them. Read back, they are shown and
 * never sent by themselves: how long the reload took, and what was decided at
 * the table since, this console cannot know.
 */
function createResults(key: string | undefined) {
  const held = key ? readBrowserMemory(key) : null;
  const kept = held ? (JSON.parse(held) as EnteredResult[]) : [];
  const [sent, setSent] = createSignal<Results<EnteredResult>>(new Map());
  /** Each failed result with the match it was entered for, which a retry sends it for again. */
  const [failed, setFailed] = createSignal<Results<EnteredResult>>(
    new Map(kept.map(result => [keyOf(result), result]))
  );
  /** Shows the match's result as sent, as not saved, or as neither. */
  function show(match: string, as: { sent?: EnteredResult; failed?: EnteredResult }) {
    batch(() => {
      setSent(results => (as.sent ? new Map(results).set(match, as.sent) : without(results, match)));
      setFailed(results => (as.failed ? new Map(results).set(match, as.failed) : without(results, match)));
    });
    const all = [...sent().values(), ...failed().values()];
    if (key) {
      keepBrowserMemory(key, all.length > 0 ? JSON.stringify(all) : null);
    }
  }
  /** Lets go of each result not saved that is no longer to send, by the event as it is now. */
  function letGo(manage: Event | null, changed: (result: EnteredResult) => void) {
    for (const [match, result] of manage ? failed() : []) {
      const found = reconcileResult(manage!, result);
      if (found !== 'send') {
        show(match, {});
      }
      if (found === 'changed') {
        changed(result);
      }
    }
  }
  return { failed, sentAt: createByKey(sent), failedAt: createByKey(failed), show, letGo };
}

/** `key`: where the results not confirmed yet are kept over a reload; nowhere without one. */
export function createResultEntry(state: () => ManageState, pod: () => Pod | undefined, key?: string): ResultEntry {
  const { failed, sentAt, failedAt, show, letGo } = createResults(key);
  // The division alone, which a result leaves as it was, so a row's result does not follow every change to the pod.
  const category = createMemo(() => pod()?.category);
  const at = (round: Round, match: Match) => {
    const { table, p1, p2 } = match;
    return { pod: category() as PodCategory, round: round.number, table, p1, p2 };
  };
  /** The result with what must stand for it: `expected`, or what stands in the console's copy now. */
  const entered = (round: Round, match: Match, outcome: Outcome, expected?: Outcome): EnteredResult => {
    const key = at(round, match);
    return { ...key, outcome, expected: expected ?? standingNow(key) };
  };
  const standingNow = (key: Entered) => {
    const data = state().data();
    return data ? standingFor(data, key) : undefined;
  };
  const matchKey = (round: Round, match: Match) => keyOf(at(round, match));
  const { ticket, latest } = createTickets();
  const queues = createQueues();

  /**
   * Sends the result once every earlier send for its match has been answered,
   * unless a newer one came first. `together`: the answer to the list it went
   * in; it goes alone only when that was refused.
   */
  function sendEntered(
    result: EnteredResult,
    together: Promise<boolean | null> = Promise.resolve(false)
  ): Promise<unknown> {
    const key = keyOf(result);
    const mine = ticket(key);
    show(key, { sent: result });
    return queues.after(key, async landed => {
      const listed = await together;
      if (!latest(key, mine)) {
        return listed ? result.outcome : landed;
      }
      const expected = landed ?? result.expected;
      const ok = listed === false ? await deliver(state(), [{ ...result, expected }]) : listed;
      if (latest(key, mine)) {
        void afterSend({ ...result, expected }, ok);
      }
      return ok ? result.outcome : landed;
    });
  }

  /** A result not taken stays in its row, with what it expected, and the event is read again to show what stands now. */
  async function afterSend(result: EnteredResult, ok: boolean | null) {
    show(keyOf(result), ok ? {} : { failed: result });
    // One that got no answer was read for already (see manageState).
    if (ok === false) {
      await state().load();
    }
    if (!ok && !state().loadError()) {
      settle();
    }
  }

  const changed = (result: EnteredResult) =>
    state().fail(t('Table {table} has changed since; enter its result again.', { table: result.table }));

  const settle = () => letGo(state().data(), changed);

  /** What a retry does once it has read the event (see reconcileResult). */
  function afterRead(result: EnteredResult, found: Reconciled) {
    if (found === 'send') {
      // Sent against what stands now: a retry after another device's change is meant to replace it.
      void sendEntered({ ...result, expected: standingNow(result) });
    } else if (found === 'changed') {
      changed(result);
    } else {
      state().clearError();
    }
  }

  /** Reads the event again, then sends the failed result, for the match it was entered for, only if it is still to send. */
  async function retry(key: string) {
    const held = failed().get(key);
    if (!held) {
      return;
    }
    const mine = ticket(key);
    show(key, { sent: held });
    const loaded = await state().load();
    // Something newer was entered for the match while the event was read: that stands.
    if (!latest(key, mine)) {
      return;
    }
    const manage = state().data();
    show(key, loaded ? {} : { failed: held });
    if (loaded && manage) {
      afterRead(held, reconcileResult(manage, held));
    }
  }

  return {
    sentFor: (round, match) => sentAt(matchKey(round, match))?.outcome,
    failedFor: (round, match) => failedAt(matchKey(round, match))?.outcome,
    conflictFor: (round, match) => {
      const result = failedAt(matchKey(round, match));
      const standing = result && standingNow(result);
      return standing && standing !== result.expected && standing !== result.outcome ? standing : undefined;
    },
    send: (round, match, outcome, expected) => void sendEntered(entered(round, match, outcome, expected)),
    sendAll: async (round, results) => {
      const all = results.map(each => entered(round, each.match, each.outcome));
      const together = deliver(state(), all);
      // After a refusal, sent at once, many results race for the event's one version and can run out of tries.
      let turn: Promise<unknown> = together;
      for (const result of all) {
        const answer = turn.then(() => together);
        turn = sendEntered(result, answer);
      }
      await turn;
    },
    retry: (round, match) => retry(matchKey(round, match)),
    settle,
    discard: (round, match) => show(matchKey(round, match), {})
  };
}
