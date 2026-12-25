/**
 * What a console's retry of a failed result finds once it reads the event
 * again: the result already stands, the table has been paired anew, or the
 * result is still to send.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { emptyTournament } from '../../shared/tournament/create.ts';
import type { Match, Tournament } from '../../shared/tournament/types.ts';
import type { Command } from '../../shared/tournament/commands.ts';
import type { Manage } from '../../src/lib/tournament/api.ts';
import type { ManageState } from '../../src/pages/tournaments/manageState.ts';
import { createResultEntry, type EnteredResult, reconcileResult } from '../../src/pages/tournaments/resultEntry.ts';
import { commandRunner, freshContext, pendingResults } from '../__utils__/commands.ts';

const run = commandRunner(freshContext(3, '10/10/2026 10:00:00'));

const players: Command[] = Array.from({ length: 4 }, (_, i) => ({
  type: 'addPlayer',
  player: { firstName: `P${i + 1}`, lastName: 'Test' }
}));
const paired = run(emptyTournament({ name: 'Night' }), ...players, { type: 'pairRound', pod: 'masters' });
const table = paired.pods[0]!.rounds[0]!.matches[0] as Match;
const entered: EnteredResult = { pod: 'masters', round: 1, ...table, outcome: 'p1' };
const report = (t: Tournament, outcome: Match['outcome']): Tournament =>
  run(t, { type: 'reportResult', pod: 'masters', round: 1, ...table, outcome });

test('a result the server took after all is not sent again', () => {
  assert.equal(reconcileResult({ tournament: report(paired, 'p1'), pending: [] }, entered), 'saved');
  assert.equal(reconcileResult({ tournament: paired, pending: [{ ...entered, at: 0 }] }, entered), 'saved');
  assert.equal(
    reconcileResult({ tournament: report(paired, 'p1'), pending: [] }, { ...entered, outcome: 'pending' }),
    'send'
  );
});

test('a result still to send, or one that differs from what stands, is sent', () => {
  assert.equal(reconcileResult({ tournament: paired, pending: [] }, entered), 'send');
  assert.equal(reconcileResult({ tournament: report(paired, 'p2'), pending: [] }, entered), 'send');
});

test('a table paired anew, or a round since, is not the match the result was for', () => {
  assert.equal(reconcileResult({ tournament: paired, pending: [] }, { ...entered, p2: 'someone else' }), 'changed');
  assert.equal(reconcileResult({ tournament: paired, pending: [] }, { ...entered, round: 2 }), 'changed');
  assert.equal(reconcileResult({ tournament: paired, pending: [] }, { ...entered, pod: 'junior' }), 'changed');
});

/** A console whose sends and reads answer only when the test says, recording what it sent and said. */
function fakeConsole(manage: () => Pick<Manage, 'tournament' | 'pending'>, reachable = false) {
  const sends: { command: Command; answer: (ok: boolean | null) => void }[] = [];
  const reads: ((ok: boolean) => void)[] = [];
  const said: string[] = [];
  let cleared = 0;
  const state = {
    deliver: (command: Command) =>
      new Promise<boolean | null>(answer => {
        sends.push({ command, answer });
      }),
    load: () =>
      new Promise<boolean>(answer => {
        reads.push(answer);
      }),
    data: () => ({ settings: { finished: false }, ...manage() }),
    // Out of reach until the test says otherwise, so a lost result waits for settle.
    loadError: () => (reachable ? null : new Error('offline')),
    fail: (message: string) => said.push(message),
    clearError: () => (cleared += 1)
  } as unknown as ManageState;
  return { state, sends, reads, said, cleared: () => cleared };
}

const settle = () =>
  new Promise(resolve => {
    setImmediate(resolve);
  });
const pod = paired.pods[0]!;
const round = pod.rounds[0]!;

const outcomes = (fake: ReturnType<typeof fakeConsole>) =>
  fake.sends.map(s => (s.command as { outcome: string }).outcome);

test('results for one match reach the server in the order entered, the later only once the earlier is answered', async () => {
  const fake = fakeConsole(() => ({ tournament: paired, pending: [] }));
  const entry = createResultEntry(
    () => fake.state,
    () => pod
  );
  entry.send(round, table, 'p1');
  await settle();
  entry.send(round, table, 'p2');
  await settle();
  assert.deepEqual(outcomes(fake), ['p1'], 'the second waits on the first');
  assert.equal(entry.sentFor(round, table), 'p2');
  fake.sends[0]!.answer(true);
  await settle();
  assert.deepEqual(outcomes(fake), ['p1', 'p2']);
  fake.sends[1]!.answer(true);
  await settle();
  assert.equal(entry.sentFor(round, table), undefined);
});

/** Two tables' reports accepted together, in a console whose pod moves on as they go. */
function acceptTwo() {
  const fake = fakeConsole(() => ({ tournament: paired, pending: [] }));
  let shown = pod;
  const entry = createResultEntry(
    () => fake.state,
    () => shown
  );
  const second = round.matches[1]!;
  const done = entry.sendAll(round, [
    { match: table, outcome: 'p1' },
    { match: second, outcome: 'p1' }
  ]);
  shown = { ...pod, category: 'junior' };
  return { fake, entry, second, done, back: () => (shown = pod) };
}

test('results accepted together go in one request, for the pod they were accepted in', async () => {
  const { fake, entry, second, done, back } = acceptTwo();
  back();
  assert.deepEqual([entry.sentFor(round, table), entry.sentFor(round, second)], ['p1', 'p1']);
  fake.sends[0]!.answer(true);
  await done;
  assert.equal(fake.sends.length, 1);
  const list = fake.sends[0]!.command as unknown as { pod: string; table: number }[];
  assert.deepEqual(
    list.map(command => [command.pod, command.table]),
    [
      ['masters', table.table],
      ['masters', second.table]
    ]
  );
  assert.deepEqual([entry.sentFor(round, table), entry.sentFor(round, second)], [undefined, undefined]);
});

test('a refused list goes one at a time, and one that got no answer waits in its rows', async () => {
  const refused = acceptTwo();
  refused.fake.sends[0]!.answer(false);
  await settle();
  assert.deepEqual(outcomes(refused.fake).slice(1), ['p1'], 'the second waits on the first');
  refused.fake.sends[1]!.answer(true);
  await settle();
  refused.fake.sends[2]!.answer(true);
  await refused.done;
  const lost = acceptTwo();
  lost.back();
  lost.fake.sends[0]!.answer(null);
  await lost.done;
  assert.equal(lost.fake.sends.length, 1);
  assert.deepEqual([lost.entry.failedFor(round, table), lost.entry.failedFor(round, lost.second)], ['p1', 'p1']);
});

test('a result entered while accepted ones are on their way lands after them', async () => {
  const { fake, entry, second, back } = acceptTwo();
  back();
  entry.send(round, second, 'p2');
  await settle();
  assert.equal(fake.sends.length, 1, 'it waits on the list');
  fake.sends[0]!.answer(true);
  await settle();
  assert.equal(entry.sentFor(round, second), 'p2');
  const { outcome, expected } = fake.sends[1]!.command as { outcome: string; expected: string };
  assert.deepEqual([outcome, expected], ['p2', 'p1']);
});

test('a result overtaken before its turn is not sent, and an older failure leaves a newer result alone', async () => {
  const fake = fakeConsole(() => ({ tournament: paired, pending: [] }));
  const entry = createResultEntry(
    () => fake.state,
    () => pod
  );
  entry.send(round, table, 'p1');
  await settle();
  entry.send(round, table, 'p2');
  entry.send(round, table, 'pending');
  fake.sends[0]!.answer(false);
  await settle();
  assert.equal(entry.failedFor(round, table), undefined, 'the first result is not offered again');
  assert.deepEqual(outcomes(fake), ['p1', 'pending'], 'p2 never went');
  fake.sends[1]!.answer(true);
  await settle();
  assert.equal(entry.sentFor(round, table), undefined);
});

test('a failed result stays with the pairing it was entered for, not whoever sits at the table after a re-pair', async () => {
  const fake = fakeConsole(() => ({ tournament: paired, pending: [] }));
  const entry = createResultEntry(
    () => fake.state,
    () => pod
  );
  entry.send(round, table, 'p1');
  await settle();
  fake.sends[0]!.answer(false);
  await settle();
  const repaired: Match = { ...table, p2: 'someone else' };
  assert.equal(entry.failedFor(round, table), 'p1');
  assert.equal(entry.failedFor(round, repaired), undefined);
  assert.equal(entry.sentFor(round, repaired), undefined);
  await entry.retry(round, repaired);
  assert.equal(fake.reads.length, 1, 'only the read after the failure: nothing to retry for the new pairing');
  assert.equal(fake.sends.length, 1);
});

test('a failed result stays until retried, and a retry overtaken by a newer result sends nothing', async () => {
  const fake = fakeConsole(() => ({ tournament: paired, pending: [] }));
  const entry = createResultEntry(
    () => fake.state,
    () => pod
  );
  entry.send(round, table, 'p1');
  await settle();
  fake.sends[0]!.answer(false);
  await settle();
  assert.equal(entry.failedFor(round, table), 'p1');
  const retried = entry.retry(round, table);
  assert.equal(entry.sentFor(round, table), 'p1', 'shown as sent while the event is read');
  entry.send(round, table, 'p2');
  fake.reads[1]!(true);
  await retried;
  await settle();
  assert.deepEqual(
    fake.sends.map(s => (s.command as { outcome: string }).outcome),
    ['p1', 'p2']
  );
});

test('a retry that finds the result saved sends nothing and clears the error', async () => {
  const fake = fakeConsole(() => ({ tournament: report(paired, 'p1'), pending: [] }));
  const entry = createResultEntry(
    () => fake.state,
    () => pod
  );
  entry.send(round, table, 'p1');
  await settle();
  fake.sends[0]!.answer(false);
  await settle();
  const retried = entry.retry(round, table);
  fake.reads[1]!(true);
  await retried;
  assert.equal(fake.sends.length, 1);
  assert.equal(fake.cleared(), 1);
  assert.equal(entry.failedFor(round, table), undefined);
});

test('a retry whose read fails keeps the result as not saved, and one paired anew says so', async () => {
  const fake = fakeConsole(() => ({ tournament: { ...paired, pods: [] }, pending: [] }));
  const entry = createResultEntry(
    () => fake.state,
    () => pod
  );
  entry.send(round, table, 'p1');
  await settle();
  fake.sends[0]!.answer(false);
  await settle();
  const unread = entry.retry(round, table);
  fake.reads[1]!(false);
  await unread;
  assert.equal(entry.failedFor(round, table), 'p1');
  const changed = entry.retry(round, table);
  fake.reads[2]!(true);
  await changed;
  assert.equal(entry.failedFor(round, table), undefined);
  assert.match(fake.said[0] ?? '', /has changed since/);
});

test('a result the server refused is not sent again, and one that now stands counts as saved', async () => {
  let shown = paired;
  const fake = fakeConsole(() => ({ tournament: shown, pending: [] }));
  const entry = createResultEntry(
    () => fake.state,
    () => pod
  );
  const second = round.matches[1]!;
  entry.send(round, table, 'p1');
  entry.send(round, second, 'p2');
  await settle();
  fake.sends[0]!.answer(null);
  fake.sends[1]!.answer(false);
  await settle();
  shown = report(paired, 'p1');
  entry.settle();
  assert.equal(fake.sends.length, 2, 'nothing sent again');
  assert.equal(entry.failedFor(round, table), undefined, 'the lost one landed after all');
  assert.equal(entry.failedFor(round, second), 'p2', 'the refused one waits for Retry');
});

const expected = (fake: ReturnType<typeof fakeConsole>) =>
  fake.sends.map(s => (s.command as { expected?: string }).expected);

test('each result expects what stood when it was entered, or the result sent before it once that lands', async () => {
  let shown = paired;
  const fake = fakeConsole(() => ({ tournament: shown, pending: [] }));
  const entry = createResultEntry(
    () => fake.state,
    () => pod
  );
  entry.send(round, table, 'p1');
  await settle();
  entry.send(round, table, 'p2');
  fake.sends[0]!.answer(true);
  shown = report(paired, 'p1');
  await settle();
  entry.send(round, table, 'tie');
  fake.sends[1]!.answer(false);
  await settle();
  fake.sends[2]?.answer(true);
  await settle();
  assert.deepEqual(outcomes(fake), ['p1', 'p2', 'tie']);
  assert.deepEqual(expected(fake), ['pending', 'p1', 'p1'], 'p2 never landed, so the tie expects p1');
});

test('a result refused because another device changed it says what stands, and a retry replaces it on purpose', async () => {
  let shown = paired;
  const fake = fakeConsole(() => ({ tournament: shown, pending: [] }));
  const entry = createResultEntry(
    () => fake.state,
    () => pod
  );
  entry.send(round, table, 'p1');
  await settle();
  assert.equal(entry.conflictFor(round, table), undefined, 'nothing failed');
  // Another judge entered p2 first: the server refuses p1, and the read after it shows p2.
  shown = report(paired, 'p2');
  fake.sends[0]!.answer(false);
  await settle();
  assert.equal(fake.reads.length, 1, 'the event is read again at once');
  fake.reads[0]!(true);
  assert.equal(entry.failedFor(round, table), 'p1');
  assert.equal(entry.conflictFor(round, table), 'p2');
  const retried = entry.retry(round, table);
  fake.reads[1]!(true);
  await retried;
  await settle();
  assert.deepEqual(expected(fake), ['pending', 'p2']);
});

test('a result landed earlier is forgotten once answered, so a change after another device’s expects that one, and Use mine replaces it', async () => {
  let shown = paired;
  const fake = fakeConsole(() => ({ tournament: shown, pending: [] }));
  const entry = createResultEntry(
    () => fake.state,
    () => pod
  );
  entry.send(round, table, 'p1');
  await settle();
  fake.sends[0]!.answer(true);
  shown = report(paired, 'p1');
  await settle();
  // Another device changes the result to p2, and this console reads it.
  shown = report(paired, 'p2');
  entry.send(round, table, 'tie');
  await settle();
  assert.deepEqual(expected(fake), ['pending', 'p2'], 'the tie expects the p2 this console shows, not its own p1');
  // A third device enters a double loss before the tie arrives: the tie is refused and the row names it.
  shown = report(paired, 'double-loss');
  fake.sends[1]!.answer(false);
  await settle();
  fake.reads[0]!(true);
  assert.equal(entry.conflictFor(round, table), 'double-loss');
  const retried = entry.retry(round, table);
  fake.reads[1]!(true);
  await retried;
  await settle();
  assert.deepEqual(expected(fake), ['pending', 'p2', 'double-loss'], 'Use mine sends against what stands now');
  fake.sends[2]!.answer(true);
  shown = report(paired, 'tie');
  await settle();
  assert.equal(entry.failedFor(round, table), undefined);
  assert.equal(entry.sentFor(round, table), undefined, 'Use mine saved the tie');
});

test('a result that failed with nothing changed since is no conflict', async () => {
  const fake = fakeConsole(() => ({ tournament: paired, pending: [] }));
  const entry = createResultEntry(
    () => fake.state,
    () => pod
  );
  entry.send(round, table, 'p1');
  await settle();
  fake.sends[0]!.answer(false);
  await settle();
  assert.equal(entry.failedFor(round, table), 'p1');
  assert.equal(entry.conflictFor(round, table), undefined);
});

test('a result that expected an earlier one from this console is no conflict when that one stands', async () => {
  let shown = paired;
  const fake = fakeConsole(() => ({ tournament: shown, pending: [] }));
  const entry = createResultEntry(
    () => fake.state,
    () => pod
  );
  entry.send(round, table, 'p1');
  await settle();
  entry.send(round, table, 'p2');
  fake.sends[0]!.answer(true);
  shown = report(paired, 'p1');
  await settle();
  fake.sends[1]!.answer(false);
  await settle();
  assert.equal(entry.failedFor(round, table), 'p2');
  assert.equal(entry.conflictFor(round, table), undefined, 'p1 is this console’s own');
});

/** A lost result at the first table, its console and what the event shows, as `shown` or as set since. */
async function lostResult() {
  let shown: Pick<Manage, 'tournament' | 'pending'> & { settings?: unknown } = { tournament: paired, pending: [] };
  const fake = fakeConsole(() => shown, true);
  const entry = createResultEntry(
    () => fake.state,
    () => pod
  );
  entry.send(round, table, 'p1');
  await settle();
  return { fake, entry, show: (next: Partial<typeof shown>) => (shown = { ...shown, ...next }) };
}

test('a result whose answer was lost, cleared since by another judge, goes only when staff press Retry', async () => {
  const { fake, entry, show } = await lostResult();
  // It landed and was cleared: the table reads as if it had never arrived.
  fake.sends[0]!.answer(null);
  await settle();
  entry.settle();
  await settle();
  assert.equal(fake.sends.length, 1);
  assert.equal(entry.failedFor(round, table), 'p1');
  show({ tournament: report(paired, 'p1') });
  entry.settle();
  assert.equal(entry.failedFor(round, table), undefined, 'let go of once the event shows it');
});

test('a lost result whose table was paired anew says so, and is let go of', async () => {
  const { fake, entry, show } = await lostResult();
  const repaired = structuredClone(paired);
  repaired.pods[0]!.rounds[0]!.matches[0]!.p2 = 'someone else';
  show({ tournament: repaired });
  fake.sends[0]!.answer(null);
  await settle();
  assert.equal(fake.sends.length, 1);
  assert.equal(entry.failedFor(round, table), undefined);
  assert.match(fake.said[0] ?? '', /has changed since/);
});

/** A console that keeps its results in this tab, opened again as after a reload. */
function reopened(fake: ReturnType<typeof fakeConsole>, key: string) {
  return createResultEntry(
    () => fake.state,
    () => pod,
    `cm-tournament-results:${key}`
  );
}

test('after a reload, a result on its way or refused is shown, and never sent by itself', async () => {
  const fake = fakeConsole(() => ({ tournament: paired, pending: [] }));
  const second = round.matches[1]!;
  const entry = reopened(fake, 'KEPT');
  entry.send(round, table, 'p1');
  entry.send(round, second, 'p2');
  await settle();
  fake.sends[1]!.answer(false);
  await settle();
  const reloaded = reopened(fake, 'KEPT');
  reloaded.settle();
  assert.equal(fake.sends.length, 2, 'nothing goes until staff press Retry');
  assert.deepEqual([reloaded.failedFor(round, table), reloaded.failedFor(round, second)], ['p1', 'p2']);
});

test('after a reload, a result that stands is let go of, and one whose round is over with another standing says so', async () => {
  let shown = paired;
  const fake = fakeConsole(() => ({ tournament: shown, pending: [] }));
  const second = round.matches[1]!;
  const entry = reopened(fake, 'SETTLED');
  entry.send(round, table, 'p1');
  entry.send(round, second, 'p2');
  shown = report(paired, 'p1');
  const landed = reopened(fake, 'SETTLED');
  landed.settle();
  assert.deepEqual([landed.failedFor(round, table), landed.failedFor(round, second)], [undefined, 'p2']);
  shown = run(shown, ...pendingResults(shown.pods[0]!), { type: 'pairRound', pod: 'masters' });
  landed.settle();
  assert.equal(reopened(fake, 'SETTLED').failedFor(round, second), undefined, 'and no longer kept');
  assert.match(fake.said[0] ?? '', /Table 2 has changed since/, 'a different result stands in the round now over');
});
