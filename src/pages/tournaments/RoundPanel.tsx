/**
 * The console's round view: the round's tables with result entry, in one
 * box: a bar for the round (picker, progress, re-pair, delete, clock),
 * a bar to narrow the room, then the tables. Pairing the next round is the
 * console head's step (ManageEvent); what Slowpoke could not do lives here:
 * when a player is added after pairing, a note says who is not seated and
 * re-pairs the round around the results already in.
 *
 * Results are entered by pressing the winner's name, then Record in the row,
 * so a slip of the finger is not a result; a double click on the name at an
 * open table records it at once, for a result read off a slip. Changing a
 * result that stands always asks, naming both sides. The filter narrows the room to
 * one table (type its number) or player, or to the tables still playing, so
 * a result called out across the room is a few keystrokes and two presses,
 * and focus comes back to the filter for the next one. Where players report
 * their own, each open match says what they reported, and staff accept a
 * lone report or settle a dispute by entering the result as usual. At a TOM
 * event results are entered in TOM, so its tables show what stands and what
 * players reported, with time extensions the only control. Archetypes are
 * entered from Players.
 */

import { useSearchParams } from '@solidjs/router';
import {
  createEffect,
  createMemo,
  createRoot,
  createSelector,
  createSignal,
  For,
  type JSX,
  on,
  onMount,
  Show,
  Suspense,
  untrack
} from 'solid-js';
import { lazyPanel } from './lazyPanel';
import { warmChunks } from '../../lib/preloadRecovery';
import { isDisputed, type PlayerReport, reportsFor } from '../../../shared/tournament/reports';
import { latestRound, repairable, withSwiss } from '../../../shared/tournament/rounds';
import { DIVISION_LABELS, type Match, type Outcome, type Pod, type Round } from '../../../shared/tournament/types';
import { Segmented } from '@ciphermaniac/design/components/Segmented';
import { Icon } from '@ciphermaniac/design/components/Icon';
import { t, tc, tn, tx } from '../../lib/i18n';
import { createMedia } from '../../lib/media';
import type { Manage } from '../../lib/tournament/api';
import {
  type Champion,
  champions,
  filterMatches,
  hasCut,
  type MatchView,
  matchViews,
  namesById,
  RESULT_WORDS,
  roundLabel,
  shownDecks,
  shownOutcome,
  STATUS_LABELS,
  unseated
} from '../../lib/tournament/present';
import { changeQuestion, outcomeLabel, outcomeNoun, recordsBefore, staffReport } from '../../lib/tournament/staff';
import { ConfirmDialog } from './ConfirmAction';
import type { ManageState } from './manageState';
import { OptionsMenu } from './OptionsMenu';
import { Clock } from './Clock';
import { ExtensionClock } from './ExtensionClock';
import type { ExtensionSelection } from './TimeExtensionDialog';
import type { PenaltySelection } from './PenaltyDialog';
import { RoundPicker, RoundStepper } from './RoundStepper';
import { matchKey, MatchTable } from './MatchTable';
import { createSteady, createSteadyBy } from '../../lib/tournament/share';
import { ChampionLine, ClockControls, DeleteRound, RepairControl } from './RoundControls';
import { createResultEntry, type HeldEntry } from './resultEntry';
import { type CorrectableCell, CorrectableResult, createRoundCorrections } from './Corrections';
import { SeatResets, StreamLink, type TableMenuOf } from './TableMenu';

// Decks are named now and then, not every round, so their picker loads when first asked for.
const CutBracket = lazyPanel(() => import('./Bracket').then(m => ({ default: m.CutBracket })));
// The sheet results take where rows are narrow; a desktop console never opens it.
const ResultSheet = lazyPanel(() => import('./ResultSheet').then(m => ({ default: m.ResultSheet })));
const PenaltyDialog = lazyPanel(() => import('./PenaltyDialog').then(m => ({ default: m.PenaltyDialog })));
const TimeExtensionDialog = lazyPanel(() =>
  import('./TimeExtensionDialog').then(m => ({ default: m.TimeExtensionDialog }))
);

interface Asking {
  table: number;
  p1: string;
  outcome: Outcome;
}

interface ResultProps {
  match: Match;
  /** Nothing can be entered: the result shows, the controls do not. */
  locked: boolean;
  /** Whether results are entered here: not at a TOM event, whose results are entered in TOM. */
  takesResults: boolean;
  pod: Pod;
  round: Round;
  /** What stands for the match, and what its players reported while it is open (see createTables). */
  row: TableState;
  /** The result sent for the match and not answered yet. */
  sent: Outcome | undefined;
  /** The result the server did not take, held in the row until it is retried or discarded. */
  failed: Outcome | undefined;
  /** What another device entered for the match since, which the result not taken would replace. */
  conflict: Outcome | undefined;
  names: Map<string, string>;
  asking: Asking | null;
  onReport: (outcome: Outcome) => void;
  onAccept: (outcome: Outcome) => void;
  onRecord: () => void;
  onKeep: () => void;
  onRetry: () => void;
  onDiscard: () => void;
  onTimeExtension?: () => void;
  /** Notes a penalty at the table (see PenaltyDialog); not for an Admin watching. */
  onPenalty?: () => void;
  /** Where rows are too narrow for their controls: the result opens the table's sheet instead. */
  onOpen?: () => void;
  /** A past Swiss round's result, which can only be corrected (see Corrections.tsx); null otherwise. */
  past: CorrectableCell | null;
  /** What the table's menu adds to its results (see TableMenu). */
  menu: TableMenuOf;
}

/** What the row shows standing for the match: the result on its way, or the one that stands. */
const standing = (row: ResultProps): Outcome => row.sent ?? row.row.shown.outcome;

/** The confirm button's word: Clear, Change for a result that stands, or Record. */
function confirmWord(from: Outcome, to: Outcome): string {
  if (to === 'pending') {
    return t('Clear');
  }
  return from === 'pending' ? tc('verb', 'Record') : t('Change');
}

/**
 * The second press a result takes, in its row, so a slip of the finger is not
 * a result. Changing one that stands names both sides.
 */
function ConfirmResult(props: ResultProps & { asking: Asking }) {
  const asked = () => {
    const from = standing(props);
    return from === 'pending'
      ? t('{result}?', { result: outcomeLabel(props.asking.outcome, props.match, props.names) })
      : changeQuestion(from, props.asking.outcome, props.match, props.names);
  };
  return (
    <div
      class='tm-result is-asking'
      role='group'
      aria-label={t('Confirm result')}
      onKeyDown={e => {
        if (e.key === 'Escape') {
          props.onKeep();
        }
      }}
    >
      <span class='tm-result-label' title={asked()}>
        {asked()}
      </span>
      <span class='tm-result-acts'>
        <button
          type='button'
          class='btn btn-primary tm-small'
          ref={el => queueMicrotask(() => el.focus())}
          onClick={() => props.onRecord()}
        >
          {confirmWord(standing(props), props.asking.outcome)}
        </button>
        <button type='button' class='btn btn-ghost tm-small' onClick={() => props.onKeep()}>
          {t('Cancel')}
        </button>
      </span>
    </div>
  );
}

/**
 * A result the server did not take, in its row: what was entered, marked as
 * not saved, with a retry and a way to drop it. When another device changed
 * the result first, the row names what it entered, and the retry replaces it.
 * The row's own press opens its sheet on a narrow screen, so neither button
 * passes its press on.
 */
function UnsavedResult(props: ResultProps & { failed: Outcome }) {
  const label = () =>
    props.conflict
      ? t('Not saved: another device entered {result}', {
          result: outcomeNoun(props.conflict, props.match, props.names)
        })
      : t('Not saved: {result}', { result: outcomeLabel(props.failed, props.match, props.names) });
  const press = (event: MouseEvent, action: () => void) => {
    event.stopPropagation();
    action();
  };
  return (
    <div class='tm-result is-unsaved' role='group' aria-label={t('Result not saved')}>
      <span class='tm-result-label is-problem' title={label()}>
        {label()}
      </span>
      <span class='tm-result-acts'>
        <button type='button' class='btn btn-secondary tm-small' onClick={e => press(e, props.onRetry)}>
          {props.conflict ? t('Use mine') : t('Retry')}
        </button>
        <button type='button' class='btn btn-ghost tm-small' onClick={e => press(e, props.onDiscard)}>
          {t('Discard')}
        </button>
      </span>
    </div>
  );
}

const NO_REPORTS: readonly PlayerReport[] = [];

/** A lone report staff can take as it is: one, or two that agree, and no dispute. */
const loneReport = (reports: readonly PlayerReport[]): Outcome | null =>
  reports.length > 0 && !isDisputed(reports) ? (reports[0]?.outcome ?? null) : null;

type Shown = ReturnType<typeof shownOutcome>;

interface TableState {
  /** The result that stands for the match, TOM's or one entered on the site (see shownOutcome). */
  shown: Shown;
  /** What the players reported for the match while it is open. */
  reports: readonly PlayerReport[];
  /** Those reports as staff read them. */
  staff: ReturnType<typeof staffReport>;
}

/** A round's reports by table, so each row reads its own table's and not the whole room's. */
function reportsByTable(reports: readonly PlayerReport[], pod: Pod, round: Round): Map<number, PlayerReport[]> {
  const byTable = new Map<number, PlayerReport[]>();
  for (const report of reports) {
    if (report.pod === pod.category && report.round === round.number) {
      byTable.set(report.table, [...(byTable.get(report.table) ?? []), report]);
    }
  }
  return byTable;
}

/**
 * What stands for a match, on one line: Open, or what the players reported,
 * with Clear once a result stands or Accept while one report waits right
 * after it (the two never meet), and the table's menu last, at the row's end.
 */
function StandingResult(props: ResultProps) {
  // A result on its way shows as sent, so the row does not read Open for as long as the answer takes.
  const shown = () => (props.sent ? { outcome: props.sent, unconfirmed: false } : props.row.shown);
  const open = () => shown().outcome === 'pending';
  /** Tie and Double loss: results a Swiss table takes, where results are entered here. */
  const even = () => props.takesResults && props.round.kind !== 'elimination';
  const report = () => props.row.staff;
  return (
    <div class='tm-result' data-table={props.match.table}>
      <span
        class='tm-result-label'
        classList={{ 'is-open': open(), 'is-reported': Boolean(report()), 'is-problem': report()?.problem }}
        title={report()?.detail}
      >
        {open() ? (report()?.label ?? t('In progress')) : t(RESULT_WORDS[shown().outcome] ?? '')}
        <Show when={report()}>{r => <span class='sr-only'>. {r().detail}</span>}</Show>
        <Show when={shown().unconfirmed}>
          <span class='tm-result-sub'> {t('not in TOM yet')}</span>
        </Show>
        <Show when={props.match.timeExtension}>
          <ExtensionClock match={props.match} round={props.round} playing={open()} />
        </Show>
      </span>
      <Show when={props.onOpen && !props.locked}>
        <button
          type='button'
          class='tm-row-open'
          aria-label={
            open()
              ? t('Enter the result of table {table}', { table: props.match.table })
              : t('Change the result of table {table}', { table: props.match.table })
          }
          onClick={event => {
            event.stopPropagation();
            props.onOpen?.();
          }}
        >
          <Icon name='chevron-right' />
        </button>
      </Show>
      {/* Where the row opens the table's sheet, the sheet has these. */}
      <Show when={!props.onOpen}>
        <Show when={props.takesResults}>
          <ResultSlot {...props} open={open()} />
        </Show>
        <span class='tm-result-acts' classList={{ 'is-locked': props.locked }}>
          <OptionsMenu name={t('table {table}', { table: props.match.table })} busy={props.locked} closeOnSelect>
            <SeatResets {...props.menu} match={props.match} />
            <Show when={even()}>
              <button type='button' class='tm-menu-item' onClick={() => props.onReport('tie')}>
                {t('Tie')}
              </button>
              <button type='button' class='tm-menu-item' onClick={() => props.onReport('double-loss')}>
                {t('Double loss')}
              </button>
            </Show>
            <Show when={props.onTimeExtension}>
              <button type='button' class='tm-menu-item' onClick={() => props.onTimeExtension?.()}>
                {t('Time extension')}…
              </button>
            </Show>
            <Show when={props.onPenalty}>
              <button type='button' class='tm-menu-item' onClick={() => props.onPenalty?.()}>
                {t('Penalty')}…
              </button>
            </Show>
            <StreamLink {...props.menu} pod={props.pod} table={props.match.table} />
          </OptionsMenu>
        </span>
      </Show>
    </div>
  );
}

/** The row's last control: Clear once a result stands, or Accept while one report waits. */
function ResultSlot(props: ResultProps & { open: boolean }) {
  return (
    <span class='tm-result-slot' classList={{ 'is-locked': props.locked }}>
      <Show
        when={props.open}
        fallback={
          <button type='button' class='btn btn-ghost tm-small' onClick={() => props.onReport('pending')}>
            {t('Clear')}
          </button>
        }
      >
        <Show when={loneReport(props.row.reports)}>
          {outcome => (
            <button type='button' class='btn tm-small tm-accept' onClick={() => props.onAccept(outcome())}>
              {t('Accept')}
            </button>
          )}
        </Show>
      </Show>
    </span>
  );
}

/**
 * A match's result cell: nothing for a bye or a missed round, which the
 * pairing decides; the result asked for, while staff confirm it; a result the
 * server did not take; or what stands, with its controls.
 */
function Result(props: ResultProps) {
  return (
    <Show when={props.match.p2 !== null} fallback={<div class='tm-result' />}>
      <Show when={props.past} fallback={<LiveResult {...props} />}>
        {past => <CorrectableResult match={props.match} round={props.round} cell={past()} />}
      </Show>
    </Show>
  );
}

/** A result that can still be entered or changed from its row. */
function LiveResult(props: ResultProps) {
  return (
    <Show
      when={props.asking}
      fallback={
        <Show when={props.sent || props.locked ? undefined : props.failed} fallback={<StandingResult {...props} />}>
          {failed => <UnsavedResult {...props} failed={failed()} />}
        </Show>
      }
    >
      {asking => <ConfirmResult {...props} asking={asking()} />}
    </Show>
  );
}

/** The bar that finds a table: its number or a player's name, and what a press on a player does. */
function RoomFilter(props: { query: string; onQuery: (value: string) => void; ref: (el: HTMLInputElement) => void }) {
  return (
    <div class='tm-box-bar tm-filter-bar'>
      <input
        ref={props.ref}
        class='search'
        type='search'
        placeholder={t('Table or player')}
        aria-label={t('Find a table or player')}
        value={props.query}
        onInput={e => props.onQuery(e.currentTarget.value)}
      />
    </div>
  );
}

/** Every table, or only those still in progress, with how many those are. */
function ShowTables(props: { openOnly: boolean; open: number; onOpenOnly: (value: boolean) => void }) {
  return (
    <Segmented
      class='tm-show-tables'
      options={[
        { value: 'all', label: t('All tables') },
        {
          value: 'open',
          label: (
            <>
              {t('In progress')}
              <Show when={props.open > 0}>
                <span class='tm-count'>{props.open}</span>
              </Show>
            </>
          )
        }
      ]}
      selected={props.openOnly ? 'open' : 'all'}
      onSelect={value => props.onOpenOnly(value === 'open')}
      ariaLabel={t('Show')}
    />
  );
}

interface RoundBarProps {
  state: ManageState;
  pod: Pod;
  round: Round;
  tom: boolean;
  /** The round can still be acted on: its latest, no champion, not TOM's. */
  live: boolean;
  played: number;
  open: number;
  waiting: boolean;
  nothingReported: boolean;
  openOnly: boolean;
  /** The Table / Bracket switch, once the pod has a top cut to draw. */
  views?: JSX.Element;
  /** The open tables whose report staff can take as it is, accepted at once (see AcceptReports). */
  plain: readonly PlainReport[];
  names: Map<string, string>;
  onAccept: (plain: readonly PlainReport[]) => void;
  onPick: (round: number) => void;
  onOpenOnly: (value: boolean) => void;
}

/**
 * The round's bar: the picker and progress, then what can be done to it
 * (re-pair, delete), then which tables show.
 */
function RoundBar(props: RoundBarProps) {
  return (
    <div class='tm-box-bar'>
      <RoundStepper pod={props.pod} selected={props.round.number} onSelect={props.onPick} />
      <span class='muted tm-num tm-round-state'>
        {t('{status} · {done} of {total} in', {
          status: t(STATUS_LABELS[props.round.status]),
          done: props.played - props.open,
          total: props.played
        })}
      </span>
      {props.views}
      <span class='tm-grow' />
      <Show when={props.tom}>
        <span class='muted'>{t('Paired in TOM')}</span>
      </Show>
      <span class='tm-round-acts'>
        <AcceptReports plain={props.plain} names={props.names} busy={props.state.busy()} onAccept={props.onAccept} />
        <Show when={props.live && repairable(props.round) && props.open > 0 && !props.waiting}>
          <RepairControl state={props.state} pod={props.pod} label={t('Re-pair round')} />
        </Show>
        <Show when={props.live && props.nothingReported}>
          <DeleteRound state={props.state} pod={props.pod} round={props.round} />
        </Show>
      </span>
      <ShowTables openOnly={props.openOnly} open={props.open} onOpenOnly={value => props.onOpenOnly(value)} />
    </div>
  );
}

/** A phone's pinned bar: the round, its clock while it runs, and the room's search, kept in reach as the tables scroll. */
function RoundPin(props: {
  state: ManageState;
  pod: Pod;
  round: Round;
  clocked: boolean;
  query: string;
  onQuery: (value: string) => void;
  onPick: (n: number) => void;
}) {
  // Mounted on a phone only, so a wider screen does not run a second clock.
  const phone = createMedia('(max-width: 640px)');
  return (
    <Show when={phone()}>
      <div class='tm-round-pin'>
        <RoundPicker pod={props.pod} selected={props.round.number} onSelect={props.onPick} />
        <Show when={props.clocked}>
          {/* A watching Admin sees the time with nothing to press. */}
          <Show when={!props.state.data()?.watching} fallback={<Clock round={props.round} set />}>
            <ClockControls state={props.state} pod={props.pod} round={props.round} />
          </Show>
        </Show>
        {/* Selected on focus, so the next table's number replaces the last one's. */}
        <input
          class='search tm-pin-search'
          type='search'
          placeholder={t('Table or player')}
          aria-label={t('Find a table or player')}
          value={props.query}
          onInput={e => props.onQuery(e.currentTarget.value)}
          onFocus={e => e.currentTarget.select()}
        />
      </div>
    </Show>
  );
}

/** The sheet for one table, reading what stands and what its players reported (see ResultSheet). */
function TableSheet(props: {
  manage: Manage;
  pod: Pod;
  round: Round;
  match: Match;
  names: Map<string, string>;
  /** What stands for the match: the result on its way, or the one shown. */
  outcome: Outcome;
  reports: readonly PlayerReport[];
  onPick: (outcome: Outcome) => void;
  onClose: () => void;
  onTimeExtension?: () => void;
  onPenalty?: () => void;
  menu: TableMenuOf;
}) {
  return (
    <Suspense>
      <ResultSheet
        match={props.match}
        round={props.round}
        names={props.names}
        decks={shownDecks(props.manage)}
        records={recordsBefore(withSwiss(props.manage.tournament, props.pod), props.round)}
        outcome={props.outcome}
        report={staffReport(props.reports, props.match, props.names) ?? null}
        lone={loneReport(props.reports)}
        onPick={outcome => props.onPick(outcome)}
        onClose={() => props.onClose()}
        onTimeExtension={props.onTimeExtension}
        onPenalty={props.onPenalty}
        menu={props.menu}
        pod={props.pod}
      />
    </Suspense>
  );
}

/**
 * Where a result is entered: in its row on a wide screen, or, 900px and under
 * where a row is too narrow for its controls, in a sheet the row opens. Not
 * while the file is locked (`held`).
 */
function createRowSheet(held: () => boolean) {
  const narrow = createMedia('(max-width: 900px)');
  const [open, setOpen] = createSignal<{ table: number; p1: string } | null>(null);
  const opens = () => narrow() && !held();
  // Here before the Wi-Fi drops: a narrow console enters every result through it.
  createEffect(() => {
    if (narrow()) {
      warmChunks([ResultSheet.preload]);
    }
  });
  // A sheet hidden by a wider window or a lock stays closed when they end.
  createEffect(() => {
    if (!opens()) {
      setOpen(null);
    }
  });
  return {
    opens,
    inRow: () => !held() && !opens(),
    openSheet: (match: Match) => setOpen({ table: match.table, p1: match.p1 }),
    closeSheet: () => setOpen(null),
    sheetMatch: (round: Round) => {
      const want = open();
      return want && opens() ? round.matches.find(m => m.table === want.table && m.p1 === want.p1) : undefined;
    }
  };
}

/** Who a re-pair would seat: added since the round was paired, with the way to seat them. */
function NotSeated(props: { state: ManageState; pod: Pod; names: string }) {
  return (
    <Show when={props.names}>
      <div class='tm-strip is-note' role='status'>
        <span>{tx('Not seated this round: {names}', { names: <strong>{props.names}</strong> })}</span>
        <span class='tm-grow' />
        <Show when={!props.state.data()?.watching}>
          <RepairControl
            state={props.state}
            pod={props.pod}
            class='btn btn-secondary tm-small'
            label={t('Re-pair to seat them')}
            names={props.names}
          />
        </Show>
      </div>
    </Show>
  );
}

/** An ended event's results stand until it is reopened, which Settings offers. */
function EndedNote() {
  const [, setParams] = useSearchParams<{ tab?: string }>();
  return (
    <div class='tm-strip is-note' role='status'>
      <span>{t('The event has ended. Reopen it to change results.')}</span>
      <span class='tm-grow' />
      <button type='button' class='btn btn-secondary tm-small' onClick={() => setParams({ tab: 'event' })}>
        {t('Settings')}
      </button>
    </div>
  );
}

interface PlainReport {
  match: Match;
  outcome: Outcome;
}

/**
 * Every plain report accepted in one go: two or more open tables whose report
 * staff can take as it is, with no dispute, no one-device pair and nothing on
 * its way in the row. The dialog lists each table, and confirming accepts
 * those it listed, in table order: a report that came in while it was open
 * waits for its own row.
 */
function AcceptReports(props: {
  plain: readonly PlainReport[];
  names: Map<string, string>;
  busy: boolean;
  onAccept: (plain: readonly PlainReport[]) => void;
}) {
  const [asked, setAsked] = createSignal<readonly PlainReport[] | null>(null);
  const count = () => asked()?.length ?? 0;
  return (
    <Show when={props.plain.length > 1}>
      <button
        type='button'
        class='btn tm-small tm-accept'
        disabled={props.busy}
        onClick={() => setAsked([...props.plain])}
      >
        {tn(props.plain.length, 'Accept {n} report', 'Accept {n} reports')}
      </button>
      <ConfirmDialog
        open={asked() !== null}
        question={tn(count(), 'Accept {n} reported result?', 'Accept {n} reported results?')}
        scope={
          <For each={asked() ?? []}>
            {plain => (
              <span class='tm-accept-line'>
                <span class='muted num'>{t('Table {table}', { table: plain.match.table })} · </span>
                {outcomeLabel(plain.outcome, plain.match, props.names)}
              </span>
            )}
          </For>
        }
        confirmLabel={t('Accept {count}', { count: count() })}
        onConfirm={() => props.onAccept(asked() ?? [])}
        onClose={() => setAsked(null)}
      />
    </Show>
  );
}

/** The round's open tables whose report staff can take as it is, in table order, less any `held` in its row. */
function plainReports(round: Round, tableOf: (match: Match) => TableState, held: (match: Match) => boolean) {
  return round.matches
    .filter(m => m.p2 !== null && tableOf(m).shown.outcome === 'pending' && !tableOf(m).staff?.problem && !held(m))
    .flatMap(match => {
      const outcome = loneReport(tableOf(match).reports);
      return outcome ? [{ match, outcome }] : [];
    })
    .sort((a, b) => a.match.table - b.match.table);
}

/** The plain reports of the round shown, while it is live and none is `held` in its row (see AcceptReports). */
function createPlain(
  round: () => Round | undefined,
  live: () => boolean,
  tableOf: (match: Match) => TableState,
  held: (round: Round, match: Match) => boolean
) {
  return createMemo(() => {
    const r = round();
    return r && live() ? plainReports(r, tableOf, match => held(r, match)) : [];
  });
}

/** A round's tables with two players, how many of those are open, and whether any result is in. */
function roundCounts(round: Round | undefined, isOpen: (match: Match) => boolean) {
  const played = round?.matches.filter(m => m.p2 !== null) ?? [];
  const open = played.filter(isOpen);
  return { played: played.length, open: open.length, nothingReported: played.every(m => m.outcome === 'pending') };
}

/**
 * A round before the latest takes no results: the server takes them for the
 * latest round only. `text` says instead whether the round can be corrected
 * (see Corrections.tsx).
 */
function PastNote(props: { past: string | null; text: string | null; onCurrent: () => void }) {
  return (
    <Show when={props.past}>
      {past => (
        <div class='tm-strip is-note' role='status'>
          <span>
            {props.text ?? t('{round} is read-only. Results are entered in the current round.', { round: past() })}
          </span>
          <span class='tm-grow' />
          <button type='button' class='btn btn-secondary tm-small' onClick={() => props.onCurrent()}>
            {t('Current round')}
          </button>
        </div>
      )}
    </Show>
  );
}

/** The lines above the round: whether the event has ended, who is not seated, and each champion. */
function RoundNotes(props: {
  state: ManageState;
  pod: Pod;
  ended: boolean;
  /** The round shown, by name, when it is not the latest. */
  past: string | null;
  /** What the note above a past round says, when not the plain read-only note (see pastNote). */
  pastText: string | null;
  onCurrent: () => void;
  /** The names of the players a re-pair would seat, joined. */
  waiting: string;
  winners: readonly Champion[];
  names: Map<string, string>;
}) {
  return (
    <>
      <Show
        when={props.ended}
        fallback={<PastNote past={props.past} text={props.pastText} onCurrent={props.onCurrent} />}
      >
        <EndedNote />
      </Show>
      <NotSeated state={props.state} pod={props.pod} names={props.waiting} />
      <For each={props.winners}>
        {won => (
          <ChampionLine
            label={
              won.division && props.winners.length > 1
                ? t('{division} champion', { division: t(DIVISION_LABELS[won.division]) })
                : t('Champion')
            }
            name={props.names.get(won.id) ?? won.id}
          />
        )}
      </For>
    </>
  );
}

/**
 * Each table of the round shown with what stands for it, its reports while it
 * is open, and those reports as staff read them: worked out once a change, not
 * again in every cell that reads them.
 */
function createTables(
  props: { manage: Manage; pod: Pod },
  round: () => Round | undefined,
  names: () => Map<string, string>
) {
  const roundReports = createMemo(() => {
    const r = round();
    return r ? reportsByTable(props.manage.reports, props.pod, r) : new Map<number, PlayerReport[]>();
  });
  function tableState(match: Match, r: Round): TableState {
    const shown = shownOutcome(match, props.pod, r, props.manage.pending);
    const reports =
      shown.outcome === 'pending'
        ? reportsFor(roundReports().get(match.table) ?? NO_REPORTS, props.pod.category, r.number, match)
        : NO_REPORTS;
    return { shown, reports, staff: staffReport(reports, match, names()) };
  }
  const tables = createMemo(() => {
    const r = round();
    return new Map((r?.matches ?? []).map(match => [matchKey(match), tableState(match, r as Round)]));
  });
  const held = createSteadyBy(tables, (now, key) => now.get(key));
  return {
    tableOf: (match: Match) => tables().get(matchKey(match)) ?? tableState(match, round() as Round),
    /** The same for a table's own row, which hears of it only when it would read differently. */
    rowOf: (match: Match) => held(matchKey(match)) ?? tableState(match, round() as Round)
  };
}

/**
 * The dialogs a table's menu opens, over the round: its time extension and a
 * penalty. `record` enters a result for a table still open, where results are
 * entered here, which a penalty that decides the match does at once.
 */
function createTableDialogs(
  props: { state: ManageState; manage: Manage; pod: Pod },
  names: () => Map<string, string>,
  sheet: { opens: () => boolean; close: () => void },
  record: (match: Match) => ((outcome: Outcome) => void) | undefined
) {
  const [extension, setExtension] = createSignal<ExtensionSelection | null>(null);
  const [penalty, setPenalty] = createSignal<PenaltySelection | null>(null);
  onMount(() => warmChunks([TimeExtensionDialog.preload]));
  /**
   * The table a dialog was opened for, whose row takes focus back once it
   * closes, found again then since a save draws the row anew: its result
   * button where a phone's sheet opened it, its menu otherwise, and the
   * pairings when the table is gone.
   */
  let opener = 0;
  const opened = (match: Match) => {
    opener = match.table;
    sheet.close();
  };
  const back = (close: () => void) => () => {
    close();
    const row = document.querySelector(`.tm-result[data-table="${opener}"]`);
    const panel = document.getElementById('console-panel');
    panel?.setAttribute('tabindex', '-1');
    (row?.querySelector<HTMLElement>(sheet.opens() ? '.tm-row-open' : '.tm-more > button') ?? panel)?.focus();
  };
  return {
    penalty: (match: Match, r: Round) =>
      props.manage.watching
        ? undefined
        : () => {
            opened(match);
            setPenalty({ round: r.number, match, record: record(match) });
          },
    extend(match: Match, r: Round) {
      opened(match);
      props.state.clearError();
      setExtension({ pod: props.pod.category, round: r.number, match });
    },
    view: () => (
      <>
        <Show when={extension()} keyed>
          {selection => (
            <Suspense>
              <TimeExtensionDialog state={props.state} selection={selection} onClose={back(() => setExtension(null))} />
            </Suspense>
          )}
        </Show>
        <Show when={penalty()} keyed>
          {selection => (
            <Suspense>
              <PenaltyDialog
                code={props.manage.code}
                selection={selection}
                names={names()}
                onClose={back(() => setPenalty(null))}
              />
            </Suspense>
          )}
        </Show>
      </>
    )
  };
}

/** The console's results, which outlive this panel; its state is one object for as long as the console is open. */
const consoleEntry = (props: { state: ManageState; manage: Manage; held: HeldEntry }) =>
  untrack(() => {
    const { state, manage, held } = props;
    return (held.entry ??= createRoot(() => {
      const entry = createResultEntry(() => state, held.pod, `cm-tournament-results:${manage.code}`);
      createEffect(on(state.data, entry.settle));
      return entry;
    }));
  });

export function RoundPanel(props: {
  state: ManageState;
  manage: Manage;
  pod: Pod;
  /** The results on their way, which outlive the tab. */
  held: HeldEntry;
  locked?: boolean;
}) {
  const tom = createSteady(() => props.manage.mode === 'tom');
  const ended = () => props.manage.settings.finished;
  const latest = () => latestRound(props.pod);
  const [picked, setPicked] = createSignal<number | null>(null);
  const [asking, setAsking] = createSignal<Asking | null>(null);
  const entry = consoleEntry(props);
  const [query, setQuery] = createSignal('');
  const [openOnly, setOpenOnly] = createSignal(false);
  let filterInput: HTMLInputElement | undefined;
  const round = createMemo(() => props.pod.rounds.find(r => r.number === picked()) ?? latest());
  // From the player list, which a result leaves as it was (see share.ts): a result draws no name again.
  const players = createMemo(() => props.manage.tournament.players);
  const names = createMemo(() => namesById({ players: players() }));
  const cut = createMemo(() => hasCut(props.pod));
  // Results are entered in the table, so the bracket is only ever a look at the cut.
  const [matchView, setMatchView] = createSignal<MatchView>('table');
  const asBracket = () => cut() && matchView() === 'bracket';
  const waiting = createMemo(() =>
    tom() || ended() || latest()?.kind !== 'swiss' ? [] : unseated(props.manage.tournament, props.pod)
  );
  const isLatest = createSteady(() => round()?.number === latest()?.number);
  /** Nothing can be entered: a watching Admin, a TOM file to reconnect, an event that has ended, or a round past (see PastNote). */
  const locked = createSteady(() => props.locked === true || ended() || !isLatest());
  const pastLabel = () => {
    const r = round();
    return r && !isLatest() ? roundLabel(r, props.pod) : null;
  };
  const fixes = createRoundCorrections(props, pastLabel);
  // Each division's champion, Masters first, once every final in the pod is decided.
  const winners = createMemo(() => champions(latest(), props.pod));
  const winner = () => winners()[0]?.id ?? null;
  /** The round's clock, run from its latest round until there is a champion, TOM's or not. */
  const timed = () => isLatest() && winner() === null;
  /** The staff controls that act on the round, offered only where its clock is, never for TOM, and not once it ends. */
  const live = () => !props.locked && !tom() && timed() && !ended();
  // A TOM event's results are entered in TOM, so its rows open no sheet and take no presses.
  const { opens, inRow, openSheet, sheetMatch, closeSheet } = createRowSheet(() => locked() || tom());
  const dialogs = createTableDialogs(props, names, { opens, close: closeSheet }, match =>
    // A penalty's loss lands only on a table still playing, as it was when the penalty was given.
    !tom() && isOpen(match) ? outcome => send(match, outcome, false, 'pending') : undefined
  );
  // Only the table asked about, and the one asked before it, draw again as the question moves.
  const askingAt = createSelector(() => {
    const choice = asking();
    return choice ? matchKey(choice) : null;
  });
  const isAsking = (match: Match) => askingAt(matchKey(match));
  const { tableOf, rowOf } = createTables(props, round, names);
  const isOpen = (match: Match) => tableOf(match).shown.outcome === 'pending';
  const counts = createMemo(() => roundCounts(round(), isOpen));
  const plain = createPlain(
    round,
    live,
    tableOf,
    (r, m) => Boolean(entry.sentFor(r, m) ?? entry.failedFor(r, m)) || isAsking(m)
  );
  const canExtend = (match: Match) => !locked() && match.p2 !== null && isOpen(match);
  // A new round, or another division, starts on its current round again; other changes keep the round shown.
  const turn = createMemo(() => `${props.pod.category} ${latest()?.number ?? 0}`);
  createEffect(on(turn, () => setPicked(null), { defer: true }));

  const shown = createMemo(() => {
    const r = round();
    if (!r) {
      return [];
    }
    return filterMatches(r.matches, names(), query()).filter(m => !openOnly() || isOpen(m));
  });

  /** Asks to record or change a result; the result already standing has nothing to ask. */
  function report(match: Match, outcome: Outcome) {
    if (tableOf(match).shown.outcome !== outcome) {
      setAsking({ table: match.table, p1: match.p1, outcome });
    }
  }

  /** After a result, the filter takes focus with its text selected, ready for the next table. */
  function backToFilter() {
    filterInput?.focus();
    filterInput?.select();
  }

  /**
   * Sends a result. `refocus`: hand the filter back for the next table; not
   * from the sheet, whose screen has no room for a keyboard.
   */
  function send(match: Match, outcome: Outcome, refocus = true, expected?: Outcome) {
    const r = round();
    setAsking(null);
    if (refocus) {
      backToFilter();
    }
    if (r) {
      entry.send(r, match, outcome, expected);
    }
  }

  function acceptAll(list: readonly PlainReport[]) {
    const r = round();
    setAsking(null);
    if (r) {
      void entry.sendAll(r, list);
    }
  }

  function record(match: Match) {
    const choice = asking();
    if (choice) {
      send(match, choice.outcome);
    }
  }

  return (
    <div class='tm-panel'>
      <RoundNotes
        state={props.state}
        pod={props.pod}
        ended={ended()}
        past={pastLabel()}
        pastText={fixes.note(round())}
        onCurrent={() => setPicked(null)}
        waiting={waiting()
          .map(id => names().get(id) ?? id)
          .join(', ')}
        winners={winners()}
        names={names()}
      />
      <Show when={round()} fallback={<p class='muted tm-empty'>{t('No rounds yet.')}</p>}>
        {r => {
          // The room's tables with result entry; also what a cut shows when it cannot be drawn as a bracket.
          const roomTable = () => (
            <>
              <RoomFilter ref={el => (filterInput = el)} query={query()} onQuery={setQuery} />
              <MatchTable
                pod={withSwiss(props.manage.tournament, props.pod)}
                round={r()}
                matches={shown()}
                names={names()}
                decks={shownDecks(props.manage)}
                pending={props.manage.pending}
                onReport={inRow() && !tom() && !locked() ? report : undefined}
                onRecord={inRow() && !tom() && !locked() ? send : undefined}
                onRow={opens() ? openSheet : undefined}
                inProgress={openOnly() ? undefined : isOpen}
                confirming={asking()}
                sent={match => entry.sentFor(untrack(r), match) ?? entry.failedFor(untrack(r), match)}
                tag={(match, id) => rowOf(match).staff?.tags[id] ?? null}
                extra={match => (
                  <Result
                    locked={locked()}
                    takesResults={!tom()}
                    match={match}
                    pod={props.pod}
                    round={r()}
                    row={rowOf(match)}
                    // A match keeps its round's number, all these read of it, so a result elsewhere asks nothing here.
                    sent={entry.sentFor(untrack(r), match)}
                    failed={entry.failedFor(untrack(r), match)}
                    conflict={entry.conflictFor(untrack(r), match)}
                    onRetry={() => void entry.retry(r(), match)}
                    onDiscard={() => entry.discard(r(), match)}
                    names={names()}
                    asking={isAsking(match) ? asking() : null}
                    onReport={o => report(match, o)}
                    onRecord={() => record(match)}
                    onAccept={outcome => send(match, outcome)}
                    onOpen={opens() ? () => openSheet(match) : undefined}
                    onTimeExtension={canExtend(match) ? () => dialogs.extend(match, r()) : undefined}
                    onPenalty={dialogs.penalty(match, r())}
                    past={isLatest() ? null : fixes.cell(match, r())}
                    menu={props}
                    onKeep={() => {
                      setAsking(null);
                      backToFilter();
                    }}
                  />
                )}
              />
              <Show when={shown().length === 0}>
                <p class='muted tm-empty'>{t('No tables match.')}</p>
              </Show>
              {fixes.log(r(), names())}
            </>
          );
          return (
            <section class='tm-box'>
              <RoundPin
                state={props.state}
                pod={props.pod}
                round={r()}
                clocked={timed() && r().status !== 'finished' && !props.manage.settings.finished}
                query={query()}
                onQuery={setQuery}
                onPick={setPicked}
              />
              <RoundBar
                state={props.state}
                pod={props.pod}
                round={r()}
                tom={tom()}
                live={live()}
                played={counts().played}
                open={counts().open}
                waiting={waiting().length > 0}
                nothingReported={counts().nothingReported}
                openOnly={openOnly()}
                onOpenOnly={setOpenOnly}
                plain={plain()}
                names={names()}
                onAccept={acceptAll}
                views={
                  <Show when={cut()}>
                    <Segmented
                      class='tm-show-tables'
                      options={matchViews()}
                      selected={matchView()}
                      onSelect={setMatchView}
                      ariaLabel={t('Show matches as')}
                    />
                  </Show>
                }
                onPick={setPicked}
              />
              <Show when={asBracket()} fallback={roomTable()}>
                <CutBracket
                  tournament={props.manage.tournament}
                  pod={props.pod}
                  pending={props.manage.pending}
                  names={names()}
                  fallback={roomTable()}
                />
              </Show>
              <Show when={sheetMatch(r())}>
                {match => (
                  <TableSheet
                    manage={props.manage}
                    pod={props.pod}
                    round={r()}
                    match={match()}
                    names={names()}
                    outcome={entry.sentFor(r(), match()) ?? tableOf(match()).shown.outcome}
                    reports={tableOf(match()).reports}
                    onPick={outcome => {
                      // Read before closing: the sheet's match is gone once it closes.
                      const picked = match();
                      closeSheet();
                      send(picked, outcome, false);
                    }}
                    onClose={closeSheet}
                    onTimeExtension={canExtend(match()) ? () => dialogs.extend(match(), r()) : undefined}
                    onPenalty={dialogs.penalty(match(), r())}
                    menu={props}
                  />
                )}
              </Show>
            </section>
          );
        }}
      </Show>
      {fixes.dialog(names, props.state)}
      {dialogs.view()}
    </div>
  );
}
