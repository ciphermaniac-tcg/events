/**
 * What the tournament pages derive from a tournament document: names by ID,
 * the current round, standings per division, a player's match history, the
 * clock, and the deck breakdown. Pure, so the organizer's page and the
 * public one show the same thing from the same data.
 */

import { isWallClock } from '../../../shared/tournament/timeZone';
import {
  isDisputed,
  isLocked,
  type PlayerReport,
  type PlayerResult,
  reportsFor
} from '../../../shared/tournament/reports';
import {
  bracketMatches,
  eliminationResult,
  type MatchRecord,
  placeFinals,
  recordLabel,
  sideResult,
  type Standing,
  swissStandings,
  tallySwiss
} from '../../../shared/tournament/standings';
import {
  activeIds,
  attendees,
  cutPodOf,
  divisionBrackets,
  finalUndecided,
  knockedOut,
  latestRound,
  livePods,
  podOf,
  regularRounds,
  repairable,
  roundComplete,
  finalWinner as scheduledWinner,
  singleElim,
  swissAttendance
} from '../../../shared/tournament/rounds';
import { type ClockState, clockState } from './clockState';
import { msg, t, tc, timeOfDay, tn } from '../i18n';
import { eventTypeOf, recommendedStructure } from '../../../shared/tournament/structure';
import {
  type Division,
  DIVISION_LABELS,
  DIVISIONS,
  type EventType,
  isDivision,
  type Match,
  matchSeats,
  type Outcome,
  playerName,
  type Pod,
  POD_LABELS,
  type PodCategory,
  type Round,
  type Tournament
} from '../../../shared/tournament/types';
import {
  applyPending,
  decksEnabled,
  isSanctioned,
  pendingFor,
  type PendingResult,
  type PublishedView,
  type TournamentMode,
  type TournamentSettings
} from '../../../shared/tournament/view';

export function namesById(tournament: Pick<Tournament, 'players'>): Map<string, string> {
  return new Map(tournament.players.map(player => [player.id, playerName(player)]));
}

const CUT_ROUND_NAMES: Record<number, string> = { 2: msg('Final'), 4: msg('Semifinals'), 8: msg('Quarterfinals') };

/** A top-cut stage by the players still in it: Final, Semifinals, Quarterfinals, then Top 16 and up. */
export const cutStageLabel = (players: number): string => {
  const name = CUT_ROUND_NAMES[players];
  return name ? t(name) : t('Top {n}', { n: players });
};

/** Whether a pod has played into a top cut, so its matches can be shown as a bracket. */
export const hasCut = (pod: Pod | undefined): boolean => pod?.rounds.some(r => r.kind === 'elimination') === true;

/** How a top cut's matches are shown: the table every round has, or the bracket. */
export type MatchView = 'table' | 'bracket';

/** The two views, named in the language shown: "Table" here is the layout, not the table a match sits at. */
export const matchViews = (): { value: MatchView; label: string }[] => [
  { value: 'table', label: tc('match view', 'Table') },
  { value: 'bracket', label: t('Bracket') }
];

/** A round's name: its number in Swiss, its stage in a top cut, whose final may also hold the match for third. */
export function roundLabel(round: Round, pod: Pod): string {
  if (round.kind === 'swiss') {
    return t('Round {n}', { n: round.number });
  }
  return singleElim(pod) ? stageLabel(pod, round.number) : cutStageLabel(bracketSize(pod, round) * 2);
}

/**
 * A single-elimination round's stage by its depth in the bracket TOM schedules, ceil(log2(players)) rounds,
 * so a round its byes or a forced loss leave short keeps its name: the last is the Final.
 */
const stageLabel = (pod: Pod, number: number) =>
  cutStageLabel(2 ** Math.max(Math.ceil(Math.log2(pod.playerIds.length)) - number + 1, 1));

/** The most matches a top cut round has in any one division's bracket. */
export function bracketSize(pod: Pod, round: Round): number {
  const cuts = divisionBrackets(pod);
  return cuts.length
    ? Math.max(
        ...cuts.map(
          cut =>
            bracketMatches(cut, cut.rounds.find(r => r.number === round.number) ?? { ...round, matches: [] }).length
        )
      )
    : bracketMatches(pod, round).length;
}

/** A top cut's winner: one division's, or null for a pod's single bracket. */
export interface Champion {
  division: Division | null;
  id: string;
}

const finalWinner = (pod: Pod, round: Round): string | undefined => {
  const bracket = bracketMatches(pod, round);
  return bracket.length === 1 ? eliminationResult(bracket[0]!)?.winner : undefined;
};

/**
 * Every bracket's winner once each final is decided, Masters first as TOM
 * lists divisions; empty while any division's cut is still playing.
 */
export function champions(round: Round | undefined, pod: Pod): Champion[] {
  if (round?.kind !== 'elimination') {
    return [];
  }
  const cuts = divisionBrackets(pod).reverse();
  if (!cuts.length) {
    const id = finalWinner(pod, round);
    return id ? [{ division: null, id }] : [];
  }
  const winners = cuts.map(cut => ({ division: cut.category as Division, id: finalWinner(cut, latestRound(cut)!) }));
  const all = Object.keys(pod.divisionCuts ?? {}).length <= cuts.length && winners.every(w => w.id !== undefined);
  return all ? (winners as Champion[]) : [];
}

/** The winner of a finished final (Masters' for a pod of several), or null while the event is still going. */
export function champion(round: Round | undefined, pod: Pod): string | null {
  return champions(round, pod)[0]?.id ?? null;
}

/** Where a pod's current round stands: how many tables are still playing, and any champion. */
export interface PodProgress {
  round: Round | undefined;
  /** Tables with two players, byes and missed rounds aside. */
  tables: number;
  /** Of those, the ones with no result yet (a result entered on the site counts). */
  open: number;
  champion: string | null;
  /** The round's name (see roundLabel), and in a top cut, the stage it leads to (see nextStageName). */
  label: string;
  next: string;
}

export function podProgress(pod: Pod, pending: readonly PendingResult[]): PodProgress {
  const round = latestRound(pod);
  const played = round?.matches.filter(m => m.p2 !== null) ?? [];
  const open = round ? played.filter(m => shownOutcome(m, pod, round, pending).outcome === 'pending').length : 0;
  const label = round ? roundLabel(round, pod) : '';
  const next = round?.kind === 'elimination' ? nextStageName(bracketSize(pod, round)) : '';
  return { round, tables: played.length, open, champion: champion(round, pod), label, next };
}

/** "3 tables open": a top cut counts matches, Swiss counts tables. */
export const openWords = (n: number, kind: Round['kind']) =>
  kind === 'elimination' ? tn(n, '{n} match open', '{n} matches open') : tn(n, '{n} table open', '{n} tables open');

const playingWords = (n: number, kind: Round['kind']) =>
  kind === 'elimination'
    ? tn(n, '{n} match playing', '{n} matches playing')
    : tn(n, '{n} table playing', '{n} tables playing');

const allInWords = (n: number, kind: Round['kind']) =>
  kind === 'elimination'
    ? tn(n, 'all {n} match in', 'all {n} matches in')
    : tn(n, 'all {n} table in', 'all {n} tables in');

const NEXT_STAGES: Record<number, string> = { 2: msg('the final'), 4: msg('semifinals'), 8: msg('quarterfinals') };

/** The name of the stage a cut round of `matches` bracket matches leads to: "semifinals", "the final". */
export function nextStageName(matches: number): string {
  const name = NEXT_STAGES[matches];
  return name ? t(name) : t('top {n}', { n: matches });
}

/** The Swiss rounds a pod plans to play, and the top cut to follow them (0 for none). */
export interface SwissPlan {
  rounds: number;
  cut: number;
}

/** A division a pod plays, with its players still in and the top cut its own attendance calls for. */
export interface DivisionCut {
  division: Division;
  active: number;
  /** 0 when the attendance calls for none, or too few are left to fill it. */
  cut: number;
  /** Whether its top cut has started, in a pod of its own (see Pod.cutOf). */
  started: boolean;
}

/**
 * The top cut of each division a pod plays, in division order: Play!
 * Pokémon's cut for that division's attendance (see attendees), and none
 * bigger than the players still in. A pod that plays divisions together still
 * cuts each on its own, by its own attendance (Tournament Rules Handbook
 * §5.2.1; every attendance table counts competitors per age division).
 */
export function divisionCuts(tournament: Tournament, pod: Pod, divisionOf: (id: string) => Division): DivisionCut[] {
  const stillIn = activeIds(tournament, pod);
  const came = attendees(pod);
  return DIVISIONS.flatMap(division => {
    const ids = pod.playerIds.filter(id => divisionOf(id) === division);
    const active = stillIn.filter(id => divisionOf(id) === division).length;
    const attendance = came.filter(id => divisionOf(id) === division).length;
    const cut = plannedCut(attendance, active, eventTypeOf(tournament));
    const started = cutPodOf(tournament, pod, division) !== undefined;
    return ids.length ? [{ division, active, cut, started }] : [];
  });
}

/** A pod's name on the page: its divisions, or for one division's top cut, that. */
export function podLabel(pod: Pod): string {
  const name = t(POD_LABELS[pod.category]);
  return pod.cutOf ? t('{division} top cut', { division: name }) : name;
}

/** The round cap a status line counts rounds against: none for a TOM event, whose rounds are TOM's to decide. */
export function roundCapOf(event: { mode: TournamentMode; settings: TournamentSettings }): number | null {
  return event.mode === 'tom' ? null : event.settings.roundCap;
}

/**
 * The Swiss rounds a pod plans: Play! Pokémon's number for its attendance
 * (see swissAttendance), held to the event's cap when it sets one.
 */
export function plannedRounds(pod: Pod, roundCap: number, type: EventType, tournament?: Tournament): number {
  const rounds = tournament?.settings
    ? regularRounds(tournament, pod)
    : recommendedStructure(swissAttendance(pod), type).rounds;
  return roundCap > 0 ? Math.min(roundCap, rounds) : rounds;
}

/**
 * A clock in words, the one place that puts them to its phase: past zero it
 * reads as time over rather than a negative time left, and a paused one says
 * so. On its face (a clock's own text) the time stands alone; `left` words it
 * for a sentence, as the status line does.
 */
export function clockWords(clock: ClockState, left = false): string {
  const time = { time: clock.time };
  if (clock.phase === 'set') {
    return clock.time;
  }
  if (clock.left <= 0) {
    return t('{time} over', time);
  }
  if (clock.phase === 'paused') {
    return left ? t('{time} left, paused', time) : t('Paused · {time}', time);
  }
  return left ? t('{time} left', time) : clock.time;
}

/** "Round 2 of 5" while a Swiss round is within the plan's `rounds`; the round's own name past it or without one. */
function roundOf(progress: PodProgress & { round: Round }, rounds: number | null): string {
  const { round } = progress;
  return round.kind === 'swiss' && rounds !== null && round.number <= rounds
    ? t('Round {n} of {total}', { n: round.number, total: rounds })
    : progress.label;
}

/** The status sentence's parts: the round, what is happening in it, and the clock when it runs. */
export function statusParts(
  progress: PodProgress,
  finished: boolean,
  clock: ClockState | null,
  rounds: number | null = null
): string[] {
  const { round, open, tables } = progress;
  if (finished) {
    return [t('Finished')];
  }
  if (!round) {
    return [t('Registration')];
  }
  if (progress.champion && open === 0) {
    return [progress.label, t('final played')];
  }
  const doing = open === 0 ? allInWords(tables, round.kind) : playingWords(open, round.kind);
  return [roundOf({ ...progress, round }, rounds), doing, ...(open > 0 && clock ? [clockWords(clock, true)] : [])];
}

/** The console's lead: the round and whether it is still playing, or where the event stands before and after its rounds. */
export function roundStatus(progress: PodProgress, finished: boolean, rounds: number | null = null): string {
  const { round, open } = progress;
  if (finished) {
    return t('Finished');
  }
  if (!round) {
    return t('Registration');
  }
  const name = roundOf({ ...progress, round }, rounds);
  return open === 0 ? t('{round} complete', { round: name }) : t('{round} in progress', { round: name });
}

/** The clock a status line reads, or null where it shows none. */
const shownClock = (round: Round | null | undefined, shown: boolean, now: number) =>
  round && shown ? clockState({ round, now }) : null;

/** The division a status describes: the first of `prefer` playing a round, else the first playing one. */
function statusPod(playing: Pod[], prefer: readonly (PodCategory | null | undefined)[]): Pod | undefined {
  const preferred = prefer.map(category => playing.find(pod => pod.category === category)).find(Boolean);
  return preferred ?? playing[0];
}

/**
 * Where the event stands, for the public page and the big screen: who is
 * registered and when round 1 starts, the round in play, or how it finished.
 * `firstRound` is the start time already formatted, or null when unset.
 * Divisions playing rounds of their own lead with the division's name, and
 * describe the first of `prefer` that plays one: the viewer's, say.
 */
export function eventStatus(
  tournament: Tournament,
  event: {
    pending: readonly PendingResult[];
    finished: boolean;
    firstRound: string | null;
    /** The event's round cap (see TournamentSettings), or null where TOM decides the rounds. */
    roundCap: number | null;
    prefer?: readonly (PodCategory | null | undefined)[];
    /** False where the viewer's strip already shows the round's clock. */
    clock?: boolean;
  },
  now: number
): string[] {
  const playing = livePods(tournament).filter(p => p.rounds.length > 0);
  const pod = statusPod(playing, event.prefer ?? []);
  if (!pod) {
    const players = tournament.players.filter(player => player.droppedAfter === null).length;
    // Staff can end an event before round 1; it then has no start to promise.
    const start = event.firstRound && !event.finished ? [t('Round 1 at {time}', { time: event.firstRound })] : [];
    return [event.finished ? t('Finished') : t('Registration'), tn(players, '{n} player', '{n} players'), ...start];
  }
  if (event.finished) {
    const swiss = pod.rounds.filter(round => round.kind === 'swiss').length;
    // The cut is chosen when play starts; only one that was played belongs in the summary.
    const cut = swiss < pod.rounds.length ? pod.cut : 0;
    return [
      t('Finished'),
      tn(swiss || pod.rounds.length, '{n} round', '{n} rounds'),
      ...(cut ? [t('Top {n}', { n: cut })] : [])
    ];
  }
  const progress = podProgress(pod, event.pending);
  const { round } = progress;
  const parts = statusParts(
    progress,
    false,
    shownClock(round, event.clock !== false, now),
    event.roundCap === null ? null : plannedRounds(pod, event.roundCap, eventTypeOf(tournament), tournament)
  );
  return playing.length > 1 ? [podLabel(pod), ...parts] : parts;
}

/** A match's result as the pairings show it. */
export const RESULT_WORDS: Partial<Record<Outcome, string>> = {
  p1: '1–0',
  p2: '0–1',
  tie: msg('Tie'),
  'double-loss': msg('Double loss'),
  bye: msg('Bye'),
  loss: msg('Missed round')
};

export const STATUS_LABELS: Record<Round['status'], string> = {
  paired: msg('Paired'),
  started: msg('In progress'),
  finished: msg('Complete')
};

/** The outcome shown for a match: TOM's, or a pending one entered on the site. */
export function shownOutcome(
  match: Match,
  pod: Pod,
  round: Round,
  pending: readonly PendingResult[]
): { outcome: Outcome; unconfirmed: boolean } {
  if (match.outcome !== 'pending') {
    return { outcome: match.outcome, unconfirmed: false };
  }
  const entered = pendingFor(pod, round, match, pending);
  return entered ? { outcome: entered.outcome, unconfirmed: true } : { outcome: 'pending', unconfirmed: false };
}

/** W, L or T for one seat of a decided match; '' while open. */
export function seatMark(outcome: Outcome, seat: 1 | 2): string {
  const side = sideResult(outcome, seat);
  return side === 'win' ? 'W' : side === 'loss' ? 'L' : side === 'tie' ? 'T' : '';
}

const MARK_LETTERS: Record<string, string> = { W: msg('W'), L: msg('L'), T: msg('T') };

/** A seat mark (see seatMark) as the language shown writes it: V, D or E in Spanish. */
export function markText(mark: string): string {
  const letter = MARK_LETTERS[mark];
  return letter ? t(letter) : mark;
}

export interface DivisionStandings {
  division: Division | null;
  rows: Standing[];
  /** The top cut it plays to: the one started, or before then, the one its attendance calls for (0 for none). */
  cut: number;
  /** Whether its top cut has started. */
  cutStarted: boolean;
  /** A single-elimination table's Finish for each player, in place of places and records (see bracketStandings). */
  finish?: Map<string, string>;
}

/** The cut a division's attendance calls for, while enough are still in to fill it (see divisionCuts). */
function plannedCut(attendance: number, active: number, type: EventType): number {
  const { cut } = recommendedStructure(attendance, type);
  return cut <= active ? cut : 0;
}

/** One division's table: Swiss places from `pod`, then the top cut `bracket` plays, if any. */
function standingsOf(tournament: Tournament, pod: Pod, only?: ReadonlySet<string>, bracket?: Pod) {
  const played = bracket ?? pod;
  const options = { ...(only ? { only } : {}), regularRounds: regularRounds(tournament, pod) };
  const rows = placeFinals(played, swissStandings(pod, tournament.players, options));
  const cutStarted = (only ? bracket : played)?.rounds.some(round => round.kind === 'elimination') === true;
  const attendance = attendees(pod).filter(id => !only || only.has(id)).length;
  const active = rows.filter(row => !row.dropped).length;
  return { rows, cut: cutStarted ? played.cut : plannedCut(attendance, active, eventTypeOf(tournament)), cutStarted };
}

/**
 * A single-elimination pod as one table, with results entered on the site
 * counted as TOM will have them: no Swiss records and no Swiss ranking, which
 * TOM's third-place comparison can refuse. The deepest finish leads; within a
 * finish, TOM's saved order (see Tournament.savedPlaces), else the players
 * still in first; then the roster's.
 */
function bracketStandings(results: Tournament, category: Pod['category'], pending: readonly PendingResult[]) {
  const tournament = applyPending(results, pending);
  const pod = tournament.pods.find(p => p.category === category)!;
  const depth = finishDepths(tournament, pod);
  const lost = knockedOut(pod, false);
  const saved = tournament.savedPlaces ?? [];
  const at = (id: string) => {
    const place = saved.indexOf(id);
    return place < 0 ? saved.length : place;
  };
  // With no order of TOM's, the players still in lead, then those who left without a loss.
  const live = (row: Standing) => (saved.length ? 0 : Number(lost.has(row.playerId) || row.dropped));
  const order = (a: Standing, b: Standing) =>
    (depth.get(b.playerId) ?? 0) - (depth.get(a.playerId) ?? 0) || at(a.playerId) - at(b.playerId) || live(a) - live(b);
  const rows = swissStandings(pod, tournament.players)
    .sort(order)
    .map((row, i) => ({ ...row, place: i + 1 }));
  const scheduled = Math.ceil(Math.log2(pod.playerIds.length));
  const label = (d: number) => (d > scheduled ? t('Winner') : d > 0 ? stageLabel(pod, d) : '');
  return { rows, cut: 0, cutStarted: false, finish: new Map([...depth].map(([id, d]) => [id, label(d)])) };
}

/**
 * How deep each player of a single-elimination pod went, by the stage TOM schedules (see stageLabel): past the
 * final for the winner; the round of the bracket match they lost; for one still in, the round they are in, or
 * the next once it is over; for one who left without a loss, the last round they played (0 for none, and for
 * one never seated).
 */
function finishDepths(tournament: Tournament, pod: Pod): Map<string, number> {
  const scheduled = Math.ceil(Math.log2(pod.playerIds.length));
  const last = latestRound(pod);
  const live = finalUndecided(tournament, pod);
  // The winner the server credits, as the winners index does; a document it did not serve reads its own.
  const winner = live
    ? undefined
    : (tournament.winner ?? tournament.savedPlaces?.[0] ?? scheduledWinner(tournament, pod));
  const lost = knockedOut(pod, false);
  const left = new Set(tournament.players.filter(p => p.droppedAfter !== null).map(p => p.id));
  const reached = live && last ? Math.min(last.number + Number(roundComplete(last)), scheduled) : 0;
  const played = new Map(
    pod.rounds.flatMap(round => round.matches.flatMap(m => [m.p1, m.p2].map(id => [id, round.number] as const)))
  );
  // Still in: the stage reached; a player never seated reaches none.
  const depthOf = (id: string, at = played.get(id) ?? 0) =>
    id === winner ? scheduled + 1 : (lost.get(id)?.number ?? (live && at && !left.has(id) ? reached : at));
  return new Map(pod.playerIds.map(id => [id, depthOf(id)]));
}

/**
 * A pod's standings. A pod of one division is one table; a pod of several is
 * ranked per division, since each division keeps its own standings and top
 * cut (Tournament Rules Handbook §5.2.1), and each takes its final places
 * from its own cut's pod (see Pod.cutOf). A division's cut pod reads as its
 * division's table.
 */
export function podStandings(
  tournament: Tournament,
  pod: Pod,
  divisionOf: (id: string) => Division,
  pending: readonly PendingResult[] = []
): DivisionStandings[] {
  const swiss = pod.cutOf && tournament.pods.find(p => p.category === pod.cutOf);
  if (swiss) {
    return podStandings(tournament, swiss, divisionOf).filter(group => group.division === pod.category);
  }
  // TOM ranks a single-elimination event as one field (SPEC 3.8, category 10).
  if (singleElim(pod)) {
    return [{ division: null, ...bracketStandings(tournament, pod.category, pending) }];
  }
  if (isDivision(pod.category)) {
    return [{ division: null, ...standingsOf(tournament, pod) }];
  }
  const groups = DIVISIONS.flatMap(division => {
    const only = new Set(pod.playerIds.filter(id => divisionOf(id) === division));
    const bracket = cutPodOf(tournament, pod, division);
    return only.size ? [{ division, ...standingsOf(tournament, pod, only, bracket) }] : [];
  });
  // One division among them, as at an unsanctioned event: one table, with no division to name.
  return groups.length === 1 ? groups.map(group => ({ ...group, division: null })) : groups;
}

/** One division's finish line: its winner, as they stand in its final standings, and the field it beat. */
interface FinalResult {
  /** The division or pod named, or empty for an event with only one. */
  label: string;
  winner: Standing;
  players: number;
  /** The top cut played, or 0 where none was. */
  cut: number;
  /** Whether the winner has a Swiss record to show: a single-elimination event has none. */
  record: boolean;
}

/**
 * A finished event's winners, one per division that played a round: first
 * place in its final standings, which is the cut's champion where a cut was
 * played and the standings leader where none was.
 */
export function finalResults(
  results: Tournament,
  divisionOf: (id: string) => Division,
  pending: readonly PendingResult[] = []
): FinalResult[] {
  // At single elimination, results entered on the site count as TOM will have them, and an event ended before
  // its final has no winner.
  const tournament = results.pods.some(singleElim) ? applyPending(results, pending) : results;
  const pods = tournament.pods.filter(pod => !pod.cutOf && pod.rounds.length > 0 && !finalUndecided(tournament, pod));
  return pods.flatMap(pod =>
    podStandings(tournament, pod, divisionOf).flatMap(group => {
      const winner = group.rows.find(row => row.place === 1);
      if (!winner) {
        return [];
      }
      const label = group.division ? divisionHeading(group.division) : pods.length > 1 ? podLabel(pod) : '';
      return [
        { label, winner, players: group.rows.length, cut: group.cutStarted ? group.cut : 0, record: !group.finish }
      ];
    })
  );
}

export function divisionHeading(division: Division | null): string {
  return division ? t(DIVISION_LABELS[division]) : '';
}

/** A player's division on the page; none at an event that isn't sanctioned, which plays everyone as one. */
export const playerDivision = (view: PublishedView, key: string): string =>
  isSanctioned(view) ? divisionHeading(view.divisions[key] ?? null) : '';

export interface HistoryRow {
  round: number;
  kind: Round['kind'];
  table: number;
  opponent: string | null;
  mark: string;
  outcome: Outcome;
}

/** One player's matches, round by round. */
export function matchHistory(pod: Pod, playerId: string): HistoryRow[] {
  return pod.rounds.flatMap(round => {
    const match = round.matches.find(m => m.p1 === playerId || m.p2 === playerId);
    if (!match) {
      return [];
    }
    const seat = match.p1 === playerId ? 1 : 2;
    return [
      {
        round: round.number,
        kind: round.kind,
        table: match.table,
        opponent: seat === 1 ? match.p2 : match.p1,
        mark: seatMark(match.outcome, seat),
        outcome: match.outcome
      }
    ];
  });
}

/** The round a player went out of a single-elimination event in, by name; null while they are in it, or elsewhere. */
export function outIn(results: Tournament, id: string, pending: readonly PendingResult[] = []): string | null {
  // Results entered on the site count, as they do in the Finish.
  const tournament = applyPending(results, pending);
  const pod = podOf(tournament, id);
  const round = pod && singleElim(pod) ? knockedOut(pod).get(id) : undefined;
  return pod && round ? roundLabel(round, pod) : null;
}

/** The pod and match a player is in this round, if any. */
export function currentMatchOf(
  tournament: Tournament,
  playerId: string
): { pod: Pod; round: Round; match: Match } | null {
  for (const pod of livePods(tournament)) {
    const round = latestRound(pod);
    const match = round?.matches.find(m => m.p1 === playerId || m.p2 === playerId);
    if (round && match) {
      return { pod, round, match };
    }
  }
  return null;
}

/**
 * Where a player sits this round, for staff walking over: a table number, a
 * bye, or null before they have a seat (unpaired, or only a missed-round loss).
 */
export function seatOf(tournament: Tournament, playerId: string): number | 'bye' | null {
  const match = currentMatchOf(tournament, playerId)?.match;
  if (!match || match.outcome === 'loss') {
    return null;
  }
  return match.p2 === null ? 'bye' : match.table;
}

export interface DeckShare {
  label: string;
  players: number;
  /** Players against the most played deck's, 0 to 1, so the top deck fills its bar. */
  fill: number;
  /** Decided matches the deck played, byes and missed rounds aside. */
  matches: number;
  /** Match win rate over those matches, ties counting half; null with none played. */
  winRate: number | null;
}

interface DeckRecord {
  won: number;
  played: number;
}

/** A decided match between two players counts for each side's deck; byes and missed rounds do not. */
function countSeat(match: Match, seat: 1 | 2, decks: Record<string, string>, tally: Map<string, DeckRecord>) {
  const id = seat === 1 ? match.p1 : match.p2;
  const label = id ? decks[id] : undefined;
  const side = sideResult(match.outcome, seat);
  if (!label || side === null || match.p2 === null) {
    return;
  }
  const entry = tally.get(label) ?? { won: 0, played: 0 };
  entry.played += 1;
  entry.won += side === 'win' ? 1 : side === 'tie' ? 0.5 : 0;
  tally.set(label, entry);
}

function deckTally(pod: Pod, decks: Record<string, string>, tally: Map<string, DeckRecord>) {
  for (const match of pod.rounds.flatMap(round => round.matches)) {
    countSeat(match, 1, decks, tally);
    countSeat(match, 2, decks, tally);
  }
}

/** How many players are on each archetype and how it has done, most played first. */
export function deckBreakdown(tournament: Tournament, decks: Record<string, string>): DeckShare[] {
  const counts = new Map<string, number>();
  for (const player of tournament.players) {
    const label = decks[player.id];
    if (label) {
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
  }
  const tally = new Map<string, DeckRecord>();
  for (const pod of tournament.pods) {
    deckTally(pod, decks, tally);
  }
  const most = Math.max(0, ...counts.values());
  return [...counts]
    .map(([label, players]) => {
      const record = tally.get(label);
      const played = record?.played ?? 0;
      return {
        label,
        players,
        fill: players / most,
        matches: played,
        winRate: record && played > 0 ? record.won / played : null
      };
    })
    .sort((a, b) => b.players - a.players || a.label.localeCompare(b.label));
}

/** The table a search asks for: a query of digits only, or null for a name search. */
export const tableQuery = (query: string): number | null => (/^\d+$/.test(query.trim()) ? Number(query.trim()) : null);

/**
 * Matches a search finds: a query of digits is a table number first, and when
 * no table has that number, it falls back to names. A name search keeps the
 * matches whose players' names contain the query, in either seat.
 */
export function filterMatches(matches: readonly Match[], names: Map<string, string>, query: string): Match[] {
  const q = query.trim().toLowerCase();
  if (!q) {
    return [...matches];
  }
  const table = tableQuery(q);
  const atTable = table === null ? [] : matches.filter(match => match.table === table);
  if (atTable.length > 0) {
    return atTable;
  }
  const hit = (id: string | null) => (id ? (names.get(id) ?? '').toLowerCase().includes(q) : false);
  return matches.filter(match => hit(match.p1) || hit(match.p2));
}

/**
 * Who a name search finds in another division when the one shown has nobody:
 * the first other pod with a hit, and the names it holds. Null for no query,
 * a table number, or a hit in the pod shown.
 */
export function foundElsewhere(
  pods: readonly Pod[],
  shown: Pod | undefined,
  names: Map<string, string>,
  query: string
): { pod: Pod; names: string[] } | null {
  const q = query.trim().toLowerCase();
  if (!q || tableQuery(q) !== null) {
    return null;
  }
  const hits = (pod: Pod) =>
    pod.playerIds.map(id => names.get(id) ?? '').filter(name => name.toLowerCase().includes(q));
  if (shown && hits(shown).length > 0) {
    return null;
  }
  const pod = pods.find(other => other !== shown && hits(other).length > 0);
  return pod ? { pod, names: hits(pod) } : null;
}

const SIDE_KEY = { win: 'wins', loss: 'losses', tie: 'ties' } as const;

/**
 * Each player's record going into a Swiss `round`, with each table's result
 * counted as soon as `outcomeOf` has one, so the room sees a finished table's
 * records as they will stand. A bye or a missed round counts once paired. A top
 * cut keeps the Swiss records it started from.
 */
export function recordsSoFar(pod: Pod, round: Round, outcomeOf: (match: Match) => Outcome): Map<string, string> {
  return new Map([...talliesSoFar(pod, round, outcomeOf)].map(([id, record]) => [id, recordLabel(record)]));
}

/** The records recordsSoFar labels, as counts, for points and the like. */
export function talliesSoFar(pod: Pod, round: Round, outcomeOf: (match: Match) => Outcome): Map<string, MatchRecord> {
  // Single elimination keeps no Swiss record.
  if (singleElim(pod)) {
    return new Map();
  }
  const tallies = tallySwiss(pod, round.number - 1);
  const matches = round.kind === 'swiss' ? round.matches : [];
  for (const match of matches) {
    const outcome = outcomeOf(match);
    for (const [seat, id] of [
      [1, match.p1],
      [2, match.p2]
    ] as const) {
      const side = sideResult(outcome, seat);
      const record = id === null ? undefined : tallies.get(id)?.record;
      if (side && record) {
        record[SIDE_KEY[side]] += 1;
      }
    }
  }
  return new Map([...tallies].map(([id, tally]) => [id, tally.record]));
}

/**
 * Active players in the pod with no real seat in its current Swiss round: a
 * late arrival whose only entry is the missed-round loss, or someone added
 * after pairing. Re-pairing the round seats them, so once the round has
 * started, when it can't be re-paired, they wait for the next one.
 */
export function unseated(tournament: Tournament, pod: Pod): string[] {
  const round = latestRound(pod);
  if (!round || !repairable(round)) {
    return [];
  }
  const seated = new Set(round.matches.filter(m => m.outcome !== 'loss').flatMap(matchSeats));
  return activeIds(tournament, pod).filter(id => !seated.has(id));
}

/** The archetypes to draw beside names: none when the event has them off. */
export function shownDecks(manage: { decks: Record<string, string>; settings: TournamentSettings }) {
  return decksEnabled(manage.settings) ? manage.decks : {};
}

export interface ReportState {
  /** How the match went for the player, by their own report or the result that stands. */
  chosen: PlayerResult | null;
  /** Their report and their opponent's say different things. */
  disputed: boolean;
  /** Their report can no longer be changed from the page. */
  locked: boolean;
  /** The result stands: accepted or entered by staff. */
  final: boolean;
}

const asResult = (outcome: Outcome, seat: 1 | 2): PlayerResult => sideResult(outcome, seat) ?? 'loss';

/** Where a player's own report of their match stands at `now` (see shared/tournament/reports.ts). */
export function reportState(
  at: { pod: Pod; round: Round; match: Match },
  event: { pending: readonly PendingResult[]; reports: readonly PlayerReport[] },
  me: string,
  now: number
): ReportState {
  const { pod, round, match } = at;
  const { pending, reports } = event;
  const seat = match.p1 === me ? 1 : 2;
  const shown = shownOutcome(match, pod, round, pending).outcome;
  if (shown !== 'pending') {
    return { chosen: asResult(shown, seat), disputed: false, locked: true, final: true };
  }
  const forMatch = reportsFor(reports, pod.category, round.number, match);
  const mine = forMatch.find(report => report.by === me);
  if (!mine) {
    return { chosen: null, disputed: false, locked: false, final: false };
  }
  return {
    chosen: asResult(mine.outcome, seat),
    disputed: isDisputed(forMatch),
    locked: isLocked(mine, now),
    final: false
  };
}

/** A short tag after a player's name in a pairings row, as what they reported. */
export interface SeatTag {
  text: string;
  /** The same word in English, whatever language `text` is in: what the pending marks key on. */
  word: string;
  /** The tag in full, for its tooltip and for assistive tech. */
  title: string;
  /** Drawn as a problem: reports that differ, or that came from one device. */
  problem: boolean;
}

/** The start of round 1 as a time, when the organizer set one. */
export const firstRoundTime = (startsAt: string): string | null => (isWallClock(startsAt) ? timeOfDay(startsAt) : null);
