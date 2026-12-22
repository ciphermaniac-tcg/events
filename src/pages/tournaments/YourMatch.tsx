/**
 * The viewer's own match on the public page, in two sizes. The strip says
 * where they sit and against whom, with the clock; where players report,
 * Report result opens it into the panel of answers. The button they pressed
 * is the state: accented once reported, marked when the opponent says
 * otherwise, and fixed once the result stands. A report can change until it
 * locks, and pressing its answer again takes it back (see
 * shared/tournament/reports.ts). Before round 1 the strip says
 * they are registered; once the event ends, where they placed.
 *
 * The viewer says who they are once (see Identify), and the device
 * remembers it; the page holds that (see PublicEvent). A signed-in account
 * that is the player is not asked: by its POP ID at a sanctioned event, or
 * by its Claim at an unsanctioned one, which it can undo from here. A
 * signed-out player is offered sign-in under the question.
 */

import { ordinal } from '../../lib/format';
import { msg, t, tn } from '../../lib/i18n';
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Suspense,
  Switch
} from 'solid-js';
import { createMedia } from '../../lib/media';
import { lazyPanel } from './lazyPanel';
import type { PlayerClaim } from '../../../shared/tournament/identify';
import { type PlayerResult, REPORT_WINDOW_MS } from '../../../shared/tournament/reports';
import { isBye, matchPoints, recordLabel, sideResult } from '../../../shared/tournament/standings';
import { hasStarted, podOf, withSwiss } from '../../../shared/tournament/rounds';
import type { Pod, Round, Match as TableMatch } from '../../../shared/tournament/types';
import { isSanctioned, type PublishedView, type TournamentView } from '../../../shared/tournament/view';
import { ApiError, type Decklist, errorText, reportAsPlayer, type SignInOffer } from '../../lib/tournament/api';
import { marksFor } from '../../../shared/tournament/checkins';
import { divisionFor, eventSeason } from '../../../shared/tournament/divisions';
import {
  currentMatchOf,
  divisionHeading,
  firstRoundTime,
  namesById,
  playerDivision,
  podStandings,
  recordsSoFar,
  reportState,
  roundLabel,
  shownOutcome,
  talliesSoFar
} from '../../lib/tournament/present';
import { Icon } from '@ciphermaniac/design/components/Icon';
import { Clock } from './Clock';
import { ConfirmAction } from './ConfirmAction';
import { createSender } from './untilAnswered';
import { ErrorLine } from './Field';
import { type Identified, IdentifyForm } from './Identify';
import { createNow } from './now';
import { DeckIcons } from './DeckIcons';
import { PlayerRequests } from './PlayerRequests';
import { pendingSuggestion, SuggestedPlayer } from './SuggestedPlayer';

// Loaded on asking: most players never sign in from here, and Settings has these already.
const SignIn = lazyPanel(() => import('./SignIn').then(m => ({ default: m.SignIn })));

const SAID: Record<PlayerResult, string> = { win: msg('You won'), loss: msg('You lost'), tie: msg('You tied') };

const REPORTED: Record<PlayerResult, string> = {
  win: msg('You reported a win'),
  loss: msg('You reported a loss'),
  tie: msg('You reported a tie')
};

/** A report filed, on the strip once its answers are put away. */
const FILED: Record<PlayerResult, string> = {
  win: msg('Reported a win'),
  loss: msg('Reported a loss'),
  tie: msg('Reported a tie')
};

/** Asked when the answer already filed is pressed again, which would take it back. */
const TAKE_BACK: Record<PlayerResult, string> = {
  win: msg('Take back your win?'),
  loss: msg('Take back your loss?'),
  tie: msg('Take back your tie?')
};

const NOT_REPORTER = msg('Someone else is already reporting for this player. Ask staff if that’s wrong.');

/** How long a report can be changed, which the notes name. */
const WINDOW = { seconds: REPORT_WINDOW_MS / 1000 };

const NOTES = {
  open: msg('Staff must accept your result.'),
  reported: msg('Staff will accept it shortly. You can change it for {seconds} seconds.'),
  /** Past the window to change it, the report only waits for staff. */
  locked: msg('Your report is locked in. Staff will accept it shortly.'),
  /** Where agreeing reports settle the match, the opponent's report is what it waits on. */
  agrees: msg('It counts once your opponent reports the same. You can change it for {seconds} seconds.'),
  agreesLocked: msg('Your report is locked in. It counts once your opponent reports the same.'),
  disputed: msg('Your reports don’t match. If you pressed the wrong one, change it. Otherwise, find a judge.'),
  /** Once the report is locked there is nothing to change: only the judge is left. */
  disputedLocked: msg('Your reports don’t match. Find a judge.')
};

interface Props {
  view: TournamentView;
  /** The viewer's player, once they have said who they are. */
  me: string | null;
  /** What they said, which reports carry; null until they say. */
  claim: PlayerClaim | null;
  /** The token of the device that reports for them, when this device is it. */
  reportToken: string | null;
  /** Whether they report from here: this device holds the token, or their account holds the seat. */
  reports: boolean;
  /** The page shows a copy kept on this device that no answer has confirmed yet, so nothing is sent from it. */
  unconfirmed?: boolean;
  onIdentified: (found: Identified) => void;
  onForget: () => void;
  /** A spectator puts the question away for the event (see PublicEvent's createMe). */
  onWatch?: () => void;
  /** Whether a phone keeps the table in view once the strip scrolls under the head: on Pairings and Standings. */
  pins?: boolean;
  onView: (view: PublishedView) => void;
  onPlayer?: (id: string) => void;
  /** The start of round 1, formatted, or null when unset. */
  firstRound: string | null;
  /** Whether an account is signed in, which the page's copy of the event cannot say until the API answers. */
  signedIn: boolean;
  /** The sign-ins the server offers, for a player who is signed out. */
  offer: SignInOffer;
  /** Ends the signed-in account's Claim on the player, then forgets it on this device. */
  onUnlink: () => Promise<void>;
  /** Asks the server again who the viewer is: a report was refused, so who the page thinks they are may be out of date. */
  onStale: () => void;
}

interface Found {
  pod: Pod;
  round: Round;
  match: TableMatch;
}

const opponentOf = (match: TableMatch, me: string) => (match.p1 === me ? match.p2 : match.p1);

/** Sign-in, asked for in place: a link until pressed, then the providers, coming back to the event. */
function SignInHere(props: { code: string; offer: SignInOffer }) {
  const [open, setOpen] = createSignal(false);
  return (
    <Show
      when={open()}
      fallback={
        <button type='button' class='tm-link-inline tm-you-signin' onClick={() => setOpen(true)}>
          {t('Sign in')}
        </button>
      }
    >
      <Suspense>
        <SignIn offer={props.offer} next={`/t/${props.code}`} />
      </Suspense>
    </Show>
  );
}

/**
 * Surname lookup is available independently of reporting permission or
 * account identity. A signed-in account that looks to be one of the players
 * is asked about them first (see SuggestedPlayer).
 */
function WhichPlayer(props: Props) {
  // Read again on each new copy of the event; No hides that player at once.
  const [declined, setDeclined] = createSignal<string | null>(null);
  const suggest = () => {
    const found = pendingSuggestion(props.view);
    return found?.key === declined() ? undefined : found;
  };
  return (
    <section class='tm-box tm-you tm-you-ask' aria-label={t('Your match')}>
      <Show
        when={suggest()}
        fallback={
          <>
            <div class='tm-you-q-row'>
              <h2 class='tm-you-q'>{t('Which player are you?')}</h2>
              <Show when={props.onWatch}>
                <button
                  type='button'
                  class='btn btn-ghost tm-small tm-you-close'
                  aria-label={t('Just watching')}
                  onClick={() => props.onWatch?.()}
                >
                  <Icon name='close' />
                </button>
              </Show>
            </div>
            <IdentifyForm
              view={props.view}
              idPrefix='lookup'
              submitLabel={t('Find my match')}
              lookup
              onFound={props.onIdentified}
            />
            <Show when={!props.signedIn}>
              <SignInHere code={props.view.code} offer={props.offer} />
            </Show>
          </>
        }
      >
        {found => (
          <SuggestedPlayer
            view={props.view}
            suggest={found()}
            onIdentified={props.onIdentified}
            onDeclined={() => setDeclined(found().key)}
          />
        )}
      </Show>
    </section>
  );
}

const CHOICES: { result: PlayerResult; label: string }[] = [
  { result: 'win', label: msg('I won') },
  { result: 'loss', label: msg('I lost') },
  { result: 'tie', label: msg('Tie') }
];

let tapped = 0;
/** When a tap was made: later than the one before it, even as the clock is set back. */
const tapNow = () => (tapped = Math.max(tapped + 1, Date.now()));

/** The viewer's report of their match: where it stands and sending it; staff accept it. */
function createReport(props: Props & { me: string }, found: () => Found | null) {
  const now = createNow();
  const untilAnswered = createSender();
  const state = () => {
    const f = found();
    return props.claim && f && f.match.p2 !== null
      ? reportState(f, { pending: props.view.pending, reports: props.view.reports ?? [] }, props.me, now())
      : null;
  };
  /** The match the page shows, as a report names it. */
  const shown = () => {
    const f = found();
    const opponent = f && opponentOf(f.match, props.me);
    return opponent ? { pod: f.pod.category, round: f.round.number, table: f.match.table, opponent } : null;
  };
  /** The last tap: the answer, or null to take it back, and the match it was for. */
  const [last, setLast] = createSignal<{ result: PlayerResult | null; match: string } | null>(null);
  const [out, setOut] = createSignal(false);
  const [failed, setFailed] = createSignal<string | null>(null);
  const over = (tap: { match: string }) => () => last() !== tap || tap.match !== JSON.stringify(shown());
  /** The last tap, until what the event holds is what it said: only then is there nothing left to show of it. */
  const unmet = () => {
    const tap = last();
    return tap && !over(tap)() && tap.result !== (state()?.chosen ?? null) ? tap : null;
  };
  /**
   * The answer on its way to the server: its button reads as pressed from the
   * press, not from the reply. 'none' is a report being taken back, which
   * reads as no answer pressed.
   */
  const sending = () => {
    const tap = out() && unmet();
    return tap ? (tap.result ?? 'none') : null;
  };
  const busy = () => sending() !== null;
  // A result that is final leaves nothing to send again.
  const error = () => (state()?.final || !unmet() ? null : failed());

  /** Sends the answer, or with null takes the report back, which starts its window to change again. */
  async function send(result: PlayerResult | null) {
    const { claim, reportToken } = props;
    const { code, version } = props.view;
    const match = shown();
    if (!claim || !match) {
      return;
    }
    const tap = { result, match: JSON.stringify(match) };
    setLast(tap);
    setOut(true);
    setFailed(null);
    const body = {
      ...(result ? { result } : { withdraw: true as const }),
      match: { ...match, version },
      tap: tapNow()
    };
    try {
      // Sent until it is answered, even once the event shows it: an earlier answer still on its way must find this one.
      const report = () => reportAsPlayer(code, claim, body, reportToken);
      props.onView((await untilAnswered(report, over(tap))).view);
    } catch (err) {
      if (last() === tap) {
        setFailed(errorText(err));
      }
      // Not theirs to report (released, or linked elsewhere since), or the event moved on.
      if (err instanceof ApiError && (err.status === 403 || err.status === 409)) {
        props.onStale();
      }
    } finally {
      if (last() === tap) {
        setOut(false);
      }
    }
  }

  return { state, busy, sending, error, send };
}

type Report = ReturnType<typeof createReport>;

/** Whether two agreeing reports settle a match here, without staff. */
const settles = (view: TournamentView) => view.mode === 'swiss' && view.settings.agreedReportsSettle;

/** The answers, what the report is waiting on, and the line that explains it. */
function ReportPanel(props: { report: Report; found: Found; settles: boolean }) {
  const s = () => props.report.state();
  const choices = () => (props.found.round.kind === 'elimination' ? CHOICES.filter(c => c.result !== 'tie') : CHOICES);
  const status = () => {
    const state = s();
    if (!state?.chosen) {
      return t('Not reported');
    }
    if (state.disputed) {
      return t('Reports don’t match');
    }
    return t(REPORTED[state.chosen]);
  };
  const note = () => {
    const state = s();
    if (!state?.chosen) {
      return props.settles ? null : t(NOTES.open);
    }
    if (state.disputed) {
      return t(state.locked ? NOTES.disputedLocked : NOTES.disputed);
    }
    if (props.settles) {
      return t(state.locked ? NOTES.agreesLocked : NOTES.agrees, WINDOW);
    }
    return t(state.locked ? NOTES.locked : NOTES.reported, WINDOW);
  };
  const fixed = () => Boolean(s()?.locked || s()?.final);
  // The answer filed, pressed again, asks before it is taken back: a double tap must not undo a report.
  const [asking, setAsking] = createSignal(false);
  const press = (result: PlayerResult, on: boolean) => {
    setAsking(on);
    if (!on) {
      void props.report.send(result);
    }
  };
  const takeBack = () => {
    setAsking(false);
    void props.report.send(null);
  };
  return (
    <div class='tm-you-panel'>
      <div class='tm-you-answers'>
        <div class='tm-report-choices' role='group' aria-label={t('Report your result')}>
          <For each={choices()}>
            {choice => {
              const on = () => (props.report.sending() ?? s()?.chosen) === choice.result;
              return (
                <button
                  type='button'
                  class='btn'
                  classList={{
                    'btn-primary': on() && !s()?.disputed,
                    'btn-secondary': !on() || Boolean(s()?.disputed),
                    'is-disputed': on() && Boolean(s()?.disputed)
                  }}
                  aria-pressed={on()}
                  disabled={props.report.busy() || (fixed() && !on())}
                  aria-disabled={fixed() ? 'true' : undefined}
                  onClick={() => {
                    if (!fixed()) {
                      press(choice.result, on());
                    }
                  }}
                >
                  {t(choice.label)}
                  <Show when={on() && s()?.disputed}>
                    <span class='sr-only'> {t('(your opponent reported otherwise)')}</span>
                  </Show>
                </button>
              );
            }}
          </For>
        </div>
        <strong class='tm-you-status' classList={{ 'is-bad': Boolean(s()?.disputed) }} role='status'>
          {status()}
        </strong>
      </div>
      <Show
        when={asking() && !fixed() && s()?.chosen}
        fallback={<Show when={note()}>{text => <p class='tm-you-note muted'>{text()}</p>}</Show>}
      >
        {chosen => (
          <div class='tm-row-actions tm-confirm' role='group' aria-label={t('Take back')}>
            <span>{t(TAKE_BACK[chosen()])}</span>
            <button
              type='button'
              class='btn btn-secondary tm-small tm-danger'
              disabled={props.report.busy()}
              onClick={takeBack}
            >
              {t('Take back')}
            </button>
            <button type='button' class='btn btn-ghost tm-small' onClick={() => setAsking(false)}>
              {t('Keep it')}
            </button>
          </div>
        )}
      </Show>
      <ErrorLine message={props.report.error()} />
    </div>
  );
}

/**
 * Report result, or once a report is filed, what it said and Change, which
 * opens the answers again; a report locked in has nothing left to change.
 */
function ReportStart(props: { report: Report; onOpen: () => void }) {
  const filed = () => {
    const state = props.report.state();
    return state && !state.disputed && !state.final ? state.chosen : null;
  };
  return (
    <Show
      when={filed()}
      fallback={
        <button type='button' class='btn btn-primary tm-small' onClick={() => props.onOpen()}>
          {t('Report result')}
        </button>
      }
    >
      {chosen => (
        <>
          <strong>{t(FILED[chosen()])}</strong>
          <Show when={!props.report.state()?.locked}>
            <button type='button' class='btn btn-ghost tm-small' onClick={() => props.onOpen()}>
              {t('Change')}
            </button>
          </Show>
        </>
      )}
    </Show>
  );
}

/** How the match went for the viewer, once it is decided; null while it is being played. */
function decided(report: Report, found: Found, me: string, view: TournamentView): PlayerResult | null {
  const state = report.state();
  if (state) {
    return state.final ? state.chosen : null;
  }
  const { outcome } = shownOutcome(found.match, found.pod, found.round, view.pending);
  return outcome === 'pending' ? null : sideResult(outcome, found.match.p1 === me ? 1 : 2);
}

function MatchLine(props: Props & { me: string; found: Found; report: Report; open: boolean; onOpen: () => void }) {
  const names = () => namesById(props.view.tournament);
  const opponent = () => opponentOf(props.found.match, props.me);
  const result = () => decided(props.report, props.found, props.me, props.view);
  const canReport = () =>
    props.view.settings.playerReporting && !props.unconfirmed && !props.open && (props.reports || !props.claim);
  /** Beside a table that may no longer be theirs, until the event answers: the round it was for. */
  const round = () => <span class='muted'>{roundLabel(props.found.round, props.found.pod)}</span>;
  return (
    <Show
      when={opponent()}
      fallback={
        <>
          <span class='tm-you-big'>{isBye(props.found.match.outcome) ? t('Bye') : t('Missed round')}</span>
          <span class='tm-you-mid muted'>{isBye(props.found.match.outcome) ? t('Counts as a win') : ''}</span>
          <span class='tm-you-end'>
            <Clock round={props.found.round} />
            <Show when={props.unconfirmed}>{round()}</Show>
          </span>
        </>
      }
    >
      {id => (
        <>
          <span class='tm-you-big'>
            <small>{t('Table')}</small>
            <span class='num'>{props.found.match.table}</span>
          </span>
          <span class='tm-you-mid'>
            <span class='muted'>{t('vs')}</span>{' '}
            <button type='button' class='tm-seat-link' onClick={() => props.onPlayer?.(id())}>
              <DeckIcons label={props.view.decks[id()]} />
              <span class='tm-name'>{names().get(id())}</span>
            </button>{' '}
            <span class='muted num'>
              {recordsSoFar(
                withSwiss(props.view.tournament, props.found.pod),
                props.found.round,
                match => shownOutcome(match, props.found.pod, props.found.round, props.view.pending).outcome
              ).get(id())}
            </span>
          </span>
          <span class='tm-you-end'>
            <Show
              when={result()}
              fallback={
                <>
                  <span class='tm-you-clock'>
                    <Show when={props.found.match.timeExtension}>
                      {extension => (
                        <span class='tm-you-extra num'>
                          {t('+{minutes} min', { minutes: extension().seconds / 60 })}
                        </span>
                      )}
                    </Show>
                    <Clock round={props.found.round} extraSeconds={props.found.match.timeExtension?.seconds} />
                  </span>
                  <Show
                    when={canReport()}
                    fallback={
                      <Switch>
                        <Match when={props.unconfirmed}>{round()}</Match>
                        <Match when={!props.view.settings.playerReporting}>
                          <span class='muted'>{t('Report your result to staff')}</span>
                        </Match>
                      </Switch>
                    }
                  >
                    <ReportStart report={props.report} onOpen={props.onOpen} />
                  </Show>
                </>
              }
            >
              {r => (
                <>
                  <Show when={props.unconfirmed}>{round()}</Show>
                  <strong>
                    {props.report.state() ? `${t('Result stands')} · ` : ''}
                    {t(SAID[r()])}
                  </strong>
                </>
              )}
            </Show>
          </span>
        </>
      )}
    </Show>
  );
}

/** Whether `el` has scrolled up under the page's head, read as the page scrolls. */
function createScrolledPast(el: () => HTMLElement | undefined) {
  const [past, setPast] = createSignal(false);
  onMount(() => {
    const node = el();
    if (!node) {
      return;
    }
    const head = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--topnav-h')) || 0;
    const observer = new IntersectionObserver(
      ([entry]) => setPast(entry !== undefined && !entry.isIntersecting && entry.boundingClientRect.top < head),
      { rootMargin: `-${head}px 0px 0px 0px` }
    );
    observer.observe(node);
    onCleanup(() => observer.disconnect());
  });
  return past;
}

/**
 * The strip's table in one line under the head, on a phone once the strip has
 * scrolled away: the table and opponent, then the clock or how it went. A
 * press goes back up to the strip; it never opens the answers.
 */
function PinnedMatch(props: Props & { me: string; found: Found; report: Report; onBack: () => void }) {
  const opponent = () => opponentOf(props.found.match, props.me);
  const result = () => decided(props.report, props.found, props.me, props.view);
  const where = () => {
    const id = opponent();
    if (!id) {
      return isBye(props.found.match.outcome) ? t('Bye') : t('Missed round');
    }
    return t('Table {table}', { table: props.found.match.table });
  };
  return (
    <button type='button' class='tm-you-pin' onClick={() => props.onBack()}>
      <strong class='num'>{where()}</strong>
      <span class='muted tm-you-pin-vs'>
        <Show when={opponent()}>{id => ` · ${t('vs')} ${namesById(props.view.tournament).get(id()) ?? ''}`}</Show>
      </span>
      <Show
        when={result()}
        fallback={<Clock round={props.found.round} extraSeconds={props.found.match.timeExtension?.seconds} />}
      >
        {r => <strong>{t(SAID[r()])}</strong>}
      </Show>
    </button>
  );
}

/** Where the viewer finished: their place in their division, record and points. */
function placeOf(view: TournamentView, me: string) {
  const pod = podOf(view.tournament, me);
  if (!pod || pod.rounds.length === 0) {
    return null;
  }
  const divisionOf = (id: string) => view.divisions[id] ?? 'masters';
  const rows = podStandings(view.tournament, pod, divisionOf).flatMap(group => group.rows);
  return rows.find(row => row.playerId === me) ?? null;
}

function MatchBox(props: Props & { me: string; askAs: PlayerClaim | null }) {
  const [open, setOpen] = createSignal(false);
  const found = () => (props.view.settings.finished ? null : currentMatchOf(props.view.tournament, props.me));
  // A new round starts on Report result again, not on the last round's open answers. Keyed by a memo, so a
  // result at another table, which redraws the view but not this round, leaves the panel as it is.
  createEffect(
    on(
      createMemo(() => {
        const f = found();
        return f ? `${f.pod.category}:${f.round.number}` : null;
      }),
      () => setOpen(false),
      { defer: true }
    )
  );
  // Props go through whole: spreading them into an object would read them once and lose later updates.
  const report = createReport(props, found);
  const placed = () => (props.view.settings.finished ? placeOf(props.view, props.me) : null);
  /** The round the viewer dropped after, once staff dropped them: the strip says so in place of their last table. */
  const dropped = () =>
    props.view.settings.finished
      ? null
      : (props.view.tournament.players.find(player => player.id === props.me)?.droppedAfter ?? null);
  const started = () => hasStarted(props.view.tournament);
  const panel = () => {
    const state = report.state();
    return props.reports && !props.unconfirmed && state && !state.final && !dropped() && (open() || state.disputed)
      ? state
      : null;
  };
  /** Another device reports for this player: this one follows the table and says why it cannot report. */
  const followsOnly = () => {
    const state = report.state();
    return !props.reports && state !== null && !state.final;
  };
  /** A looked-up player asked to report: the exact claim comes first. */
  const confirming = () => open() && !props.claim && found() !== null;
  const division = () => playerDivision(props.view, props.me);
  const record = () => {
    const f = found();
    return f ? ownRecord(props.view, f, props.me) : null;
  };
  let box: HTMLElement | undefined;
  const phone = createMedia('(max-width: 640px)');
  const past = createScrolledPast(() => box);
  const pinned = () => (props.pins && phone() && past() && !dropped() ? found() : null);
  return (
    <section ref={box} class='tm-box tm-you' aria-label={t('Your match')}>
      <Show when={!props.unconfirmed && pinned()}>
        {f => (
          <PinnedMatch {...props} found={f()} report={report} onBack={() => box?.scrollIntoView({ block: 'start' })} />
        )}
      </Show>
      <div class='tm-you-top'>
        <Switch
          fallback={
            <>
              <span class='tm-you-big'>{started() ? t('Not paired') : t('Registered')}</span>
              <span class='tm-you-mid'>
                {!started() && props.firstRound ? t('Round 1 at {time}', { time: props.firstRound }) : ''}
              </span>
            </>
          }
        >
          <Match when={placed()}>
            {row => (
              <>
                <span class='tm-you-big'>
                  <small>{t('Place')}</small>
                  <span class='num'>{ordinal(row().place)}</span>
                </span>
                <span class='tm-you-mid num'>
                  {recordLabel(row().record)} · {tn(row().points, '{n} pt', '{n} pts')}
                </span>
              </>
            )}
          </Match>
          <Match when={dropped()}>
            {after => (
              <>
                <span class='tm-you-big'>{t('Dropped')}</span>
                <span class='tm-you-mid'>{t('After round {n}', { n: after() })}</span>
              </>
            )}
          </Match>
          <Match when={found()}>
            {/* A dispute opens the panel on its own, so Report result goes whenever the panel shows. */}
            {f => (
              <MatchLine
                {...props}
                found={f()}
                report={report}
                open={Boolean(panel()) || confirming()}
                onOpen={() => setOpen(true)}
              />
            )}
          </Match>
        </Switch>
      </div>
      <Show when={followsOnly()}>
        <p class='tm-you-panel tm-you-note muted'>{t(NOT_REPORTER)}</p>
      </Show>
      <Show when={confirming()}>
        <div class='tm-you-panel'>
          <IdentifyForm
            view={props.view}
            idPrefix='report'
            submitLabel={t('Confirm reporting player')}
            expect={props.me}
            onFound={found => {
              setOpen(true);
              props.onIdentified(found);
            }}
          />
          <button type='button' class='btn btn-ghost' onClick={() => setOpen(false)}>
            {t('Cancel')}
          </button>
        </div>
      </Show>
      <Show
        when={panel() && found()}
        fallback={
          <Show when={report.error()}>
            {message => (
              <div class='tm-you-panel'>
                <ErrorLine message={message()} />
              </div>
            )}
          </Show>
        }
      >
        {f => <ReportPanel report={report} found={f()} settles={settles(props.view)} />}
      </Show>
      <Show when={!props.unconfirmed && !props.view.settings.finished && !dropped() && props.askAs}>
        {claim => (
          <PlayerRequests
            view={props.view}
            me={props.me}
            claim={claim()}
            reportToken={props.reportToken}
            onView={props.onView}
            onStale={props.onStale}
          />
        )}
      </Show>
      <WhoLine {...props} division={division()} record={record()} />
    </section>
  );
}

/** The player's own record and points as they stand, results already in at this round's tables counted; the place waits for the end. */
function ownRecord(view: TournamentView, f: { pod: Pod; round: Round }, me: string): string | null {
  const outcomeOf = (match: TableMatch) => shownOutcome(match, f.pod, f.round, view.pending).outcome;
  const tally = talliesSoFar(withSwiss(view.tournament, f.pod), f.round, outcomeOf).get(me);
  return tally ? `${recordLabel(tally)} · ${tn(matchPoints(tally), '{n} pt', '{n} pts')}` : null;
}

/**
 * Who the box is for, and the way out when it is someone else's: forgetting
 * them on this device, or for an account's Claim, undoing it. An account
 * that is the player by its POP ID is that player wherever it signs in.
 */
function WhoLine(props: Props & { me: string; division: string; record: string | null }) {
  const [error, setError] = createSignal<string | null>(null);
  // How the signed-in account is this player, if it is: by its POP ID, or by its Claim.
  const via = () => (props.view.viewer.me === props.me ? props.view.viewer.via : null);
  async function unlink() {
    setError(null);
    try {
      await props.onUnlink();
    } catch (err) {
      setError(errorText(err));
    }
  }
  return (
    <>
      <div class='tm-you-who'>
        <span class='muted'>
          <Show when={props.onPlayer} fallback={namesById(props.view.tournament).get(props.me)}>
            {open => (
              <button type='button' class='tm-seat-link' onClick={() => open()(props.me)}>
                <span class='tm-name'>{namesById(props.view.tournament).get(props.me)}</span>
              </button>
            )}
          </Show>
          {props.division ? ` · ${props.division}` : ''}
          <Show when={props.record}>
            {' · '}
            <span class='num tm-you-record'>{props.record}</span>
          </Show>
          {via() === 'claim' ? ` · ${t('Linked to your account')}` : ''}
        </span>
        <Switch
          fallback={
            <button type='button' class='btn btn-ghost tm-small' onClick={() => props.onForget()}>
              {t('Not you?')}
            </button>
          }
        >
          <Match when={via() === 'pop'}>{null}</Match>
          <Match when={via() === 'claim'}>
            <ConfirmAction
              label={t('Not you?')}
              question={t('Unlink from your account?')}
              confirmLabel={t('Unlink')}
              danger
              onConfirm={() => void unlink()}
            />
          </Match>
        </Switch>
      </div>
      <ErrorLine message={error()} />
    </>
  );
}

/**
 * Where check-in stands for a registration, as far as the page can say: a
 * paper list waits for staff, and a digital one with nothing else asked of it
 * (no fee, no TOM) is all its player has to do. Otherwise, when round 1 is.
 */
function checkInLine(view: TournamentView, list: Decklist): string {
  if (list.mode === 'paper' && view.settings.decklists !== 'off') {
    return t('Hand your list to staff to check in');
  }
  if (marksFor(view, undefined).length === 0) {
    return t('Checked in');
  }
  const first = firstRoundTime(view.settings.startsAt);
  return first ? t('Round 1 at {time}', { time: first }) : '';
}

/** Before round 1, the registration this device or account holds, over the tabs: that it is in, check-in, and whose. */
export function RegisteredCard(props: { view: TournamentView; list: Decklist }) {
  const division = () =>
    isSanctioned(props.view)
      ? ` · ${divisionHeading(divisionFor(props.list.birthDate, eventSeason(props.view.tournament)))}`
      : '';
  return (
    <section class='tm-box tm-you' aria-label={t('Your registration')}>
      <div class='tm-you-top'>
        <span class='tm-you-big'>{t('Registered')}</span>
        <span class='tm-you-mid'>{checkInLine(props.view, props.list)}</span>
      </div>
      <div class='tm-you-who'>
        <span class='muted'>
          {props.list.firstName} {props.list.lastName}
          {division()}
        </span>
      </div>
    </section>
  );
}

/** The selected player's table, or read-only surname lookup until a player is selected. */
export function YourMatch(props: Props) {
  const reporting = () => props.view.settings.playerReporting;
  // Lookup is enough to show a table; reporting still needs a separate claim.
  const known = () => props.me !== null;
  return (
    <Switch>
      <Match when={!known()}>
        {/* A finished event has no match to find; its results are on the page. */}
        <Show when={!props.view.settings.finished}>
          <WhichPlayer {...props} />
        </Show>
      </Match>
      <Match when={props.me}>
        {/* Requests go from the device that holds the player's seat, reporting or not. */}
        {me => (
          <MatchBox
            {...props}
            me={me()}
            claim={reporting() ? props.claim : null}
            askAs={props.reports ? props.claim : null}
          />
        )}
      </Match>
    </Switch>
  );
}
