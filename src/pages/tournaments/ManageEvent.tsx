/**
 * /host/:code: running an event. Staff land here from their list or from an
 * invite link (`?invite=`), which adds them to the event's staff on the way in.
 */

import { divisionLookup } from '../../../shared/tournament/divisions';
import { A, useNavigate, useSearchParams } from '@solidjs/router';
import {
  createEffect,
  createMemo,
  createSignal,
  type JSX,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Suspense,
  Switch,
  untrack
} from 'solid-js';
import {
  activeIds,
  cutPodsOf,
  hasStarted as eventStarted,
  latestRound,
  livePods,
  roundComplete
} from '../../../shared/tournament/rounds';

import type { Pod, Round } from '../../../shared/tournament/types';
import { notCheckedIn, openMarks } from '../../../shared/tournament/checkins';
import { Segmented } from '@ciphermaniac/design/components/Segmented';
import { TabPanel, Tabs } from '@ciphermaniac/design/components/Tabs';
import { Icon } from '@ciphermaniac/design/components/Icon';
import { msg, t, tn, tx } from '../../lib/i18n';
import { errorText, joinStaff, type Manage } from '../../lib/tournament/api';
import {
  divisionCuts,
  namesById,
  podLabel,
  podProgress,
  type PodProgress,
  roundStatus,
  shownDecks,
  unseated
} from '../../lib/tournament/present';
import { type NextStep, nextStep, swissPlanOf } from '../../lib/tournament/staff';
import { session } from './session';
import { latestValue } from '../../lib/resource';
import { Skeleton } from '@ciphermaniac/design/components/Skeleton';
import { SessionGate } from './SessionGate';
import { ErrorLine } from './Field';
import { createCopied } from './copied';
import { ErrorState } from '@ciphermaniac/design/components/ErrorState';
import { consoleEvery, lookOnReturn, schedulePolls } from '../../lib/tournament/viewPoll';
import { LiveDataStatus } from './LiveDataStatus';
import { createManage, type ManageState } from './manageState';
import type { HeldEntry } from './resultEntry';
import '../../styles/pages/tournament-console.css';
import { ClockControls } from './RoundControls';
import { EndEventStep, type RoundEnd, RoundEndSplit } from './NextStep';
import { createTomLink, type Lapse, type TomLink, TomStatus } from './TomSyncPanel';
import { createDropGate, DropAsk, podDrops } from './dropGate';
import { Trail } from './Trail';
import { pageTitle } from '../../lib/title';
import { warmChunks } from '../../lib/preloadRecovery';
import { lazyPanel } from './lazyPanel';
import { BarIcon } from './BarIcon';
import { TabBar } from './TabBar';
import type { PenaltyStart } from './PenaltiesPanel';

// Pairings is the tab a running event lives on, so only it loads with the page;
// the others load when opened (decklists are read before the event, the
// players and settings tabs mostly before it too, standings between rounds).
const DecklistsPanel = lazyPanel(() => import('./DecklistsPanel').then(m => ({ default: m.DecklistsPanel })));
const PenaltiesPanel = lazyPanel(() => import('./PenaltiesPanel').then(m => ({ default: m.PenaltiesPanel })));
const PlayersPanel = lazyPanel(() => import('./PlayersPanel').then(m => ({ default: m.PlayersPanel })));
const StandingsTable = lazyPanel(() => import('./StandingsTable').then(m => ({ default: m.StandingsTable })));
const EventPanel = lazyPanel(() => import('./EventPanel').then(m => ({ default: m.EventPanel })));
const StaffSheet = lazyPanel(() => import('./StaffSheet').then(m => ({ default: m.StaffSheet })));
// Asked for now, beside the event, rather than once the event has arrived; a failure is the tab's to show,
// and trying the tab again asks again.
const loadRoundPanel = () => import('./RoundPanel');
let roundPanel: ReturnType<typeof loadRoundPanel> | undefined = loadRoundPanel();
roundPanel.catch(() => undefined);
const RoundPanel = lazyPanel(() => {
  const loading = roundPanel ?? loadRoundPanel();
  roundPanel = undefined;
  return loading.then(m => ({ default: m.RoundPanel }));
});
// Only a signed-out visitor sees it, and the console waited on it before it could ask for the event.
const SignIn = lazyPanel(() => import('./SignIn').then(m => ({ default: m.SignIn })));

type Tab = 'round' | 'players' | 'standings' | 'decklists' | 'penalties' | 'event';

type TabOption = { value: Tab; label: string; locked?: string; count?: number; name?: string };

const PAIRINGS_LOCKED = msg('Pairings open once round 1 starts.');
const PENALTIES_LOCKED = msg('Penalty notes open once round 1 is paired.');

const TABS: TabOption[] = [
  { value: 'round', label: msg('Pairings') },
  { value: 'players', label: msg('Players') },
  { value: 'standings', label: msg('Standings') },
  { value: 'decklists', label: msg('Decklists') },
  { value: 'penalties', label: msg('Penalties') },
  { value: 'event', label: msg('Settings') }
];

/** A division with no pod yet: nothing paired, nothing playing. */
const NO_PROGRESS: PodProgress = { round: undefined, tables: 0, open: 0, champion: null, label: '', next: '' };

/** What a TOM event's head says to do once following its file stops, by why. */
const TOM_LAPSES: Record<Lapse, string> = {
  permission: msg('allow access to the .tdf to keep players updated'),
  unreadable: msg('pick the .tdf again to keep players updated'),
  other: msg('pick the .tdf again to keep players updated'),
  conflict: msg('reconnect the .tdf to keep players updated'),
  older: msg('reconnect the .tdf to keep players updated')
};

/** What a TOM event's head adds to the round: whether TOM has every result entered here. */
function tomPart(tom: TomLink): string {
  if (tom.locked()) {
    return t(TOM_LAPSES[tom.lapse()]);
  }
  const n = tom.pending();
  return n ? tn(n, '{n} result to write', '{n} results to write') : t('TOM has every result');
}

/** Pairing the pod's next round or stage, asking first about any drop request still open (see dropGate). */
function PairButton(props: {
  state: ManageState;
  manage: Manage;
  pod: Pod | undefined;
  label: string;
  ready: boolean;
  primary?: boolean;
}) {
  const gate = createDropGate({
    state: () => props.state,
    manage: () => props.manage,
    pod: () => props.pod
  });
  return (
    <>
      <button
        type='button'
        class={props.primary === false ? 'btn btn-secondary' : 'btn btn-primary'}
        classList={{ 'is-waiting': !props.ready }}
        disabled={!props.ready || props.state.busy()}
        onClick={() => gate.pair()}
      >
        {props.label}
      </button>
      {gate.dialog(props.label)}
    </>
  );
}

/** What the disabled step says while the round plays, when it is not pairing. */
const WAITING_WORDS: Partial<Record<RoundEnd, string>> = { cut: msg('Start top cut'), end: msg('End event') };

/** The step to take next, disabled while the round still plays. */
const WaitingStep = (props: { label: string }) => (
  <button type='button' class='btn btn-primary is-waiting' disabled>
    {props.label}
  </button>
);

/** What still holds round 1 back, by check, "3 not paid, 1 list not received.", or null; the site asks only these two. */
function openChecks(manage: Manage): string | null {
  const checkins = manage.checkins ?? {};
  const marks = notCheckedIn(manage, manage.tournament.players, checkins).flatMap(player =>
    openMarks(manage, checkins[player.id])
  );
  const paid = marks.filter(mark => mark === 'paid').length;
  const lists = marks.length - paid;
  const parts = [
    paid && t('{n} not paid', { n: paid }),
    lists && tn(lists, '{n} list not received', '{n} lists not received')
  ];
  return marks.length > 0 ? `${parts.filter(Boolean).join(', ')}.` : null;
}

/** Why round 1 cannot pair yet, as the server would refuse it (see pairingRefusal), or null. */
function firstRoundBlock(manage: Manage, active: number): string | null {
  if (active < 2) {
    return t('Add players to pair');
  }
  if (eventStarted(manage.tournament)) {
    return null;
  }
  return openChecks(manage);
}

/**
 * Keeps the open tab clear of the strip's fade (its scroll padding) as the clock beside the tabs grows
 * (paused, a pod's name, its time setter) and the strip, short of room, scrolls. The strip shows a tab
 * only as it opens. Only a narrowing strip moves, so one widening leaves a hand scroll where it was.
 */
function keepOpenTab(row: HTMLElement) {
  let last = Infinity;
  const watch = new ResizeObserver(([entry]) => {
    const strip = entry?.target as HTMLElement;
    const tab = strip.querySelector('.active')?.getBoundingClientRect().right ?? 0;
    const over = tab - strip.getBoundingClientRect().right + 36;
    if (strip.clientWidth < last && over > 0) {
      strip.scrollLeft += over;
    }
    // A hidden row (a phone's) measures 0, and showing it again is a narrowing from nothing.
    last = strip.clientWidth || Infinity;
  });
  onMount(() => watch.observe(row.firstElementChild as Element));
  onCleanup(() => watch.disconnect());
}

/** The round whose clock the console runs: the pod's latest, until it is finished or crowns a champion. */
function clockRound(progress: PodProgress, finished: boolean): Round | null {
  const { round } = progress;
  return round && round.status !== 'finished' && !progress.champion && !finished ? round : null;
}

/** Where the event pairs more than one pod, the step names the one it pairs: the pod picked under the tabs. */
function forPod(step: NextStep, pod: Pod | undefined, pods: number): NextStep {
  return 'label' in step && pod?.rounds.length && pods > 1
    ? { ...step, label: t('{step} for {pod}', { step: step.label, pod: podLabel(pod) }) }
    : step;
}

/**
 * The console's head, the same on every tab: the event, where its round
 * stands, and the step to take next. TOM pairs a TOM event's rounds, so
 * its head says instead when TOM last saved the file, with the results TOM
 * does not have yet to write into it, or the file to reconnect (see
 * TomSyncPanel).
 */
function Hero(props: {
  state: ManageState;
  manage: Manage;
  pod: Pod | undefined;
  progress: PodProgress;
  /** The round whose clock the head shows, which only a phone draws (wider screens, the tab row's). */
  clock: Round | null;
  tom: TomLink | null;
}) {
  const finished = () => props.manage.settings.finished;
  const progress = () => props.progress;
  const waiting = () =>
    props.manage.mode === 'swiss' && props.pod ? unseated(props.manage.tournament, props.pod).length : 0;
  const active = () => (props.pod ? activeIds(props.manage.tournament, props.pod).length : 0);
  const cuts = createMemo(() =>
    props.pod ? divisionCuts(props.manage.tournament, props.pod, divisionLookup(props.manage.tournament)) : []
  );
  const swissOver = () => (props.pod ? cutPodsOf(props.manage.tournament, props.pod).length > 0 : false);
  // A division's bracket, or another pod paired apart, still playing: the event is not over for them.
  const othersPlaying = () =>
    livePods(props.manage.tournament).some(p => {
      const round = latestRound(p);
      return p.category !== props.pod?.category && round !== undefined && !roundComplete(round);
    });
  const plan = createMemo(() =>
    props.pod ? swissPlanOf(props.manage.tournament, props.pod, props.manage.settings.roundCap) : null
  );
  /** The lead of the meta line: where the round stands, then what else needs saying about it. */
  const lead = () => {
    const { tom } = props;
    const extra = tom ? [tomPart(tom)] : waiting() ? [t('{n} not seated', { n: waiting() })] : [];
    const rounds = tom ? null : (plan()?.rounds ?? null);
    // A console that cannot reach the site says so, rather than showing an old round as the current one.
    const stale = props.state.loadError() ? [t('not updating')] : [];
    return [roundStatus(progress(), finished(), rounds), ...extra, ...stale].join(' · ');
  };
  const step = createMemo(() =>
    props.tom
      ? ({ kind: 'none' } satisfies NextStep)
      : forPod(nextStep(progress(), finished(), plan()), props.pod, props.manage.tournament.pods.length)
  );
  /** The step, when it is of the kind asked for. */
  const stepOf = <K extends NextStep['kind']>(kind: K) => {
    const s = step();
    return s.kind === kind ? (s as Extract<NextStep, { kind: K }>) : null;
  };
  const pairStep = () => stepOf('pair');
  /** The champion is known; a third-place match still playing holds the end back. */
  const closeStep = () => stepOf('close');
  /** A Swiss round's end, as RoundEndSplit lays it out; round one and the top cut's rounds only pair. */
  const roundEnd = () => {
    const s = step();
    if (s.kind === 'decide' || (s.kind === 'pair' && swissOver() && cuts().some(c => !c.started && c.cut > 0))) {
      const cut = plan()?.cut ?? 0;
      return { ...s, end: (cut > 0 ? 'cut' : 'end') as RoundEnd };
    }
    return s.kind === 'pair' && progress().round?.kind === 'swiss' ? { ...s, end: 'pair' as RoundEnd } : null;
  };
  /** Why round 1 cannot pair yet, while it is the step; null once it can. */
  const firstBlock = () => (pairStep() !== null && !progress().round ? firstRoundBlock(props.manage, active()) : null);
  const firstBlocked = () => firstBlock() !== null;
  /** Whether the main step pairs a round now: not a top cut or the end, which no drop request holds back. */
  const pairsNow = () => {
    const end = roundEnd();
    return end ? end.end === 'pair' && end.ready : Boolean(pairStep()?.ready);
  };
  // Players who asked to drop are answered before the next round pairs them (see dropGate).
  const drops = () => (pairsNow() ? podDrops(props.manage, props.pod).length : 0);
  const reason = () => {
    const first = firstBlock();
    if (first) {
      return first;
    }
    return drops()
      ? tn(drops(), '{n} drop request waiting', '{n} drop requests waiting')
      : (pairStep() ?? stepOf('decide') ?? closeStep())?.reason;
  };
  // The open tables need no saying twice: the lead already counts them.
  const openTablesOnly = () => reason() === tn(progress().open, '{n} table open', '{n} tables open');
  const action = (
    <Switch>
      <Match when={props.tom}>{tom => <TomStatus link={tom()} />}</Match>
      <Match when={props.pod && roundEnd()}>
        {s => (
          <Show when={s().ready} fallback={<WaitingStep label={t(WAITING_WORDS[s().end] ?? s().label)} />}>
            <RoundEndSplit
              state={props.state}
              manage={props.manage}
              pod={props.pod as Pod}
              label={s().label}
              step={s().end}
              cuts={cuts()}
              swissOver={swissOver()}
            />
          </Show>
        )}
      </Match>
      <Match when={pairStep()}>
        {s => (
          <PairButton
            state={props.state}
            manage={props.manage}
            pod={props.pod}
            label={s().label}
            ready={s().ready && !firstBlocked()}
          />
        )}
      </Match>
      <Match when={closeStep()}>
        {s => (
          <Show when={s().ready} fallback={<WaitingStep label={t('End event')} />}>
            <EndEventStep state={props.state} manage={props.manage} primary={!othersPlaying()} />
          </Show>
        )}
      </Match>
    </Switch>
  );
  return (
    <>
      <Trail here={props.manage.tournament.info.name} tab='organizing' />
      <section class='tm-hero tm-console-hero'>
        <div class='tm-console-title'>
          <div class='tm-hero-text'>
            <h1>{props.manage.tournament.info.name}</h1>
            {/* Each part keeps the dot after it, so the line wraps between parts and never starts on a dot. */}
            <p class='hero-meta'>
              <span class='tm-meta-part tm-meta-lead'>
                {lead()}
                <span class='dot'>·</span>
              </span>
              <span class='tm-meta-part'>
                <CodeCopy code={props.manage.code} />
                <span class='dot'>·</span>
              </span>
              <span class='tm-meta-part'>
                {props.manage.mode === 'tom' ? t('Run in TOM') : t('Swiss on this site')}
                <span class='dot'>·</span>
              </span>
              <span class='tm-meta-part'>
                {tn(props.manage.tournament.players.length, '{n} player', '{n} players')}
                <span class='dot'>·</span>
              </span>
              <span class='tm-meta-part'>
                <A href={`/t/${props.manage.code}`}>{t('Public page')}</A>
                <span class='dot'>·</span>
              </span>
              {/* Its own tab, since it goes on the projector while the console keeps running. */}
              <a href={`/t/${props.manage.code}?screen=1`} target='_blank' rel='noopener'>
                {t('Big screen')}
              </a>
            </p>
          </div>
        </div>
        <div class='tm-console-steps'>
          <Show when={props.pod && props.clock}>
            {round => <ClockControls state={props.state} pod={props.pod as Pod} round={round()} class='is-large' />}
          </Show>
          <DropAsk state={props.state} manage={props.manage} pod={props.pod} />
          <div class='tm-next'>
            {action}
            <Show when={reason() && !openTablesOnly()}>
              <span class='tm-next-reason'>{reason()}</span>
            </Show>
          </div>
        </div>
      </section>
    </>
  );
}

/** The event's code, which copies the public page's link when pressed and says so for a moment. */
function CodeCopy(props: { code: string }) {
  const { copied, copy } = createCopied();
  return (
    <button
      type='button'
      class='tm-code-copy'
      aria-label={t('Copy the public page link')}
      onClick={() => void copy(`${location.origin}/t/${props.code}`)}
    >
      <span class='num tm-hold' classList={{ 'is-said': copied() }} data-rest={props.code} data-said={t('Copied')}>
        {copied() ? t('Copied') : props.code}
      </span>
    </button>
  );
}

const TAB_ICONS: Record<Tab, () => JSX.Element> = {
  round: () => <BarIcon name='pairings' />,
  players: () => <Icon name='users' size={20} />,
  standings: () => <BarIcon name='podium' />,
  decklists: () => <Icon name='list' size={20} />,
  penalties: () => <BarIcon name='flag' />,
  event: () => <BarIcon name='settings' />
};

/**
 * Why something the console tried did not happen, above the tabs, and
 * brought into view when it is set (`follow`): a row action far down the
 * roster would otherwise fail out of sight. Pairings keeps a failed result in
 * its row, so there the page stays where it is.
 */
function ConsoleError(props: { message: string | null; follow: boolean }) {
  let line: HTMLDivElement | undefined;
  createEffect(
    on(
      () => props.message,
      message => {
        if (message && untrack(() => props.follow)) {
          queueMicrotask(() => line?.scrollIntoView({ block: 'nearest' }));
        }
      }
    )
  );
  // Only while there is something to say, so an empty line takes no room in the page.
  return (
    <Show when={props.message}>
      <div ref={line}>
        <ErrorLine message={props.message} />
      </div>
    </Show>
  );
}

/** Whether any pod has a round paired: until then the Pairings tab has nothing to show. */
const hasStarted = (manage: Manage) => manage.tournament.pods.some(p => latestRound(p) !== undefined);

/**
 * The Players tab counts the drop requests waiting on staff, so one is seen
 * from any tab: a drop holds back the next round.
 */
function withRequests(option: TabOption, manage: Manage): TabOption {
  const drops = (manage.requests ?? []).filter(request => request.status === 'open').length;
  // A phone's bar has room for one number by the tab's icon; the tab's name still says what it counts.
  return option.value === 'players' && drops
    ? {
        ...option,
        count: drops,
        name: [option.label, tn(drops, '{n} drop request waiting', '{n} drop requests waiting')].join(' · ')
      }
    : option;
}

/** Until round 1 is paired, Pairings has nothing to show and a penalty has no round to be noted in. */
const UNTIL_STARTED: Partial<Record<Tab, string>> = { round: PAIRINGS_LOCKED, penalties: PENALTIES_LOCKED };

/** The console's tabs: Decklists only while the event takes them, Pairings and Penalties locked until round 1. */
const tabsFor = (manage: Manage): TabOption[] =>
  TABS.filter(option => option.value !== 'decklists' || manage.settings.decklists !== 'off').map(option => {
    const locked = hasStarted(manage) ? undefined : UNTIL_STARTED[option.value];
    const shown = { ...option, label: t(option.label) };
    return withRequests(locked ? { ...shown, locked: t(locked) } : shown, manage);
  });

/** The tab the console opens on: Pairings once the event is running, Players before it. */
const defaultTab = (manage: Manage): Tab => (hasStarted(manage) ? 'round' : 'players');

function Console(props: { state: ReturnType<typeof createManage>; manage: Manage }) {
  // In the URL, so a reload mid-event comes back to the same tab and pod.
  const [params, setParams] = useSearchParams<{ tab?: string; pod?: string; show?: string }>();
  const tabs = () => tabsFor(props.manage);
  // The strip has the room to name each tab in full.
  const wideTabs = () =>
    tabs().map(option => ({ value: option.value, label: option.name ?? option.label, locked: option.locked }));
  const tab = (): Tab =>
    tabs().some(option => option.value === params.tab && !option.locked)
      ? (params.tab as Tab)
      : defaultTab(props.manage);
  // The roster's filter (?show=) is the Players tab's alone, so another tab leaves it behind; Players again keeps it.
  const setTab = (value: Tab) =>
    setParams(
      {
        tab: value === defaultTab(props.manage) ? undefined : value,
        show: value === 'players' ? params.show : undefined
      },
      { replace: true }
    );
  // A failed deck check's penalty, which the Penalties tab begins its form with.
  const [penaltyStart, setPenaltyStart] = createSignal<PenaltyStart | null>(null);
  // The player whose sheet is open, from a name on the roster or standings; never from a pairing, whose names record results.
  const [sheetId, setSheetId] = createSignal<string | null>(null);
  const sheetPlayer = () => props.manage.tournament.players.find(player => player.id === sheetId());
  // A player removed while their sheet is open takes the sheet with them, and it stays shut if the ID comes back.
  createEffect(() => {
    if (sheetId() !== null && !sheetPlayer()) {
      setSheetId(null);
    }
  });
  const pods = () => props.manage.tournament.pods;
  // Until one is picked, the first pod still in play: a pod whose divisions have cut has nothing left to pair.
  const pod = createMemo(
    () => pods().find(p => p.category === params.pod) ?? livePods(props.manage.tournament)[0] ?? pods()[0]
  );
  // Pairings fills it when first opened, and the console keeps it: a result not saved is still there after another tab.
  const held: HeldEntry = { pod };
  // A TOM event's file is linked for as long as the console is open, whatever the tab.
  // The other tabs, fetched while the venue's Wi-Fi holds rather than when one is opened.
  onMount(() =>
    warmChunks([
      PlayersPanel.preload,
      StandingsTable.preload,
      DecklistsPanel.preload,
      PenaltiesPanel.preload,
      EventPanel.preload,
      StaffSheet.preload
    ])
  );
  // An Admin watching changes nothing, so their console neither follows the .tdf nor offers the event's controls.
  // eslint-disable-next-line solid/reactivity -- who is watching is fixed for as long as the console is open
  const watching = props.manage.watching === true;
  const tom =
    // eslint-disable-next-line solid/reactivity -- an event's mode never changes, and the link lives as long as the console
    !watching && props.manage.mode === 'tom'
      ? createTomLink({
          manage: () => props.manage,
          onSynced: async answer => (answer ? props.state.take(answer) : props.state.load())
        })
      : null;
  const progress = createMemo(() => {
    const p = pod();
    return p ? podProgress(p, props.manage.pending) : NO_PROGRESS;
  });
  const clock = () => clockRound(progress(), props.manage.settings.finished);
  // A round or cut paired from the head opens its pairings, wherever the console was, unless the organizer has left it.
  let open = true;
  onCleanup(() => (open = false));
  const heroState: ManageState = {
    // eslint-disable-next-line solid/reactivity -- the console's state is the same object for as long as it is open
    ...props.state,
    send: async (command, shows) => {
      const sent = await props.state.send(command, shows);
      if (open && sent && (command.type === 'pairRound' || command.type === 'startTopCut')) {
        setTab('round');
        // Focus follows to the new pairings, rather than falling to the page with the button pressed,
        // once they are drawn: the panel's first draw may wait a moment on its code.
        requestAnimationFrame(() => {
          const panel = document.getElementById('console-panel');
          panel?.setAttribute('tabindex', '-1');
          panel?.focus();
        });
      }
      return sent;
    }
  };
  return (
    <div class='tm-page tm-console' classList={{ 'is-pairings': tab() === 'round' }}>
      <Show when={watching}>
        <p class='muted'>{t('Read only. You’re not on this event’s staff.')}</p>
      </Show>
      <fieldset class='tm-readonly' disabled={watching}>
        <Hero state={heroState} manage={props.manage} pod={pod()} progress={progress()} clock={clock()} tom={tom} />
      </fieldset>
      {/* The round's clock ends the tab row. A phone hides the row and shows the head's clock instead. */}
      <div class='tm-tabrow' ref={keepOpenTab}>
        <Tabs id='console' options={wideTabs()} selected={tab()} onSelect={setTab} ariaLabel={t('Event sections')} />
        <Show when={pod() && clock()}>
          {round => (
            <fieldset class='tm-readonly tm-tab-clock' disabled={watching}>
              <ClockControls state={props.state} pod={pod() as Pod} round={round()} />
            </fieldset>
          )}
        </Show>
      </div>
      {/* A phone's tabs, in a bar along the bottom of the screen as the dashboard's are. */}
      <TabBar
        id='console-bar'
        panel='console-panel'
        label={t('Event sections')}
        class='tm-tabbar'
        tabs={tabs()}
        selected={tab()}
        onSelect={setTab}
        icon={value => TAB_ICONS[value]()}
      />
      <Show when={tom}>{link => <ErrorLine message={link().error()} />}</Show>
      <Show when={pods().length > 1 && (tab() === 'round' || tab() === 'standings')}>
        <Segmented
          class='tm-pod-switch'
          options={pods().map(p => ({ value: p.category, label: podLabel(p) }))}
          selected={pod()?.category ?? 'masters'}
          onSelect={value => setParams({ pod: value }, { replace: true })}
          ariaLabel={t('Division')}
        />
      </Show>
      <ConsoleError message={props.state.error()} follow={tab() !== 'round'} />
      <TabPanel tabs='console' selected={tab()}>
        {/* A Suspense of its own for each tab opened, so one whose code is still on the way shows its skeleton at once. */}
        <Show when={tab()} keyed>
          <Suspense fallback={<Skeleton height='240px' />}>
            <Show when={tab() === 'round'}>
              <Show when={pod()} fallback={<p class='muted'>{t('Add players to start pairing.')}</p>}>
                {p => (
                  <RoundPanel
                    state={props.state}
                    manage={props.manage}
                    pod={p()}
                    held={held}
                    locked={watching || tom?.locked()}
                  />
                )}
              </Show>
            </Show>
            <Show when={tab() === 'players'}>
              <PlayersPanel state={props.state} manage={props.manage} onPlayer={setSheetId} />
            </Show>
            <Show when={tab() === 'standings'}>
              <Show when={pod()}>
                {p => {
                  // Worked out while Standings is open only, not on every refresh behind Pairings.
                  const names = createMemo(() => namesById(props.manage.tournament));
                  const divisionOf = createMemo(() => divisionLookup(props.manage.tournament));
                  return (
                    <StandingsTable
                      tournament={props.manage.tournament}
                      pod={p()}
                      names={names()}
                      decks={shownDecks(props.manage)}
                      divisionOf={divisionOf()}
                      tiebreakers
                      onPlayer={setSheetId}
                      hideCutDecks={
                        props.manage.settings.deckVisibility !== 'always' && !props.manage.settings.finished
                      }
                    />
                  );
                }}
              </Show>
            </Show>
            <Show when={tab() === 'decklists'}>
              <DecklistsPanel
                state={props.state}
                manage={props.manage}
                onPenalty={start => {
                  setPenaltyStart(start);
                  setTab('penalties');
                }}
              />
            </Show>
            <Show when={tab() === 'penalties'}>
              <PenaltiesPanel
                state={props.state}
                manage={props.manage}
                start={penaltyStart()}
                onStarted={() => setPenaltyStart(null)}
              />
            </Show>
            <Show when={tab() === 'event'}>
              <fieldset class='tm-readonly' disabled={watching}>
                <EventPanel state={props.state} manage={props.manage} tom={tom} />
              </fieldset>
            </Show>
          </Suspense>
        </Show>
      </TabPanel>
      <Show when={sheetPlayer()}>
        {player => (
          <StaffSheet
            state={props.state}
            manage={props.manage}
            player={player()}
            onClose={() => setSheetId(null)}
            onPlayer={setSheetId}
          />
        )}
      </Show>
    </div>
  );
}

/**
 * Why the console did not open, and who asked: a refusal is almost always the
 * wrong account, so switching is one press away.
 */
function Refused(props: { message: string | undefined; name: string | undefined }) {
  return (
    <Show when={props.message}>
      <ErrorLine message={props.message} />
      <p class='muted'>
        {tx('Signed in as {name}. {link}', {
          name: props.name,
          link: <A href='/settings'>{t('Switch account in Settings')}</A>
        })}
      </p>
    </Show>
  );
}

/** Longer than the console's slowest looks are apart (see consoleEvery), so waiting for the next is not called late. */
const LATE_MS = 35_000;

/** Whether the console shows Pairings with a table still open in any pod, for how often it looks again (see consoleEvery). */
function pollEvery(manage: Manage | null, tab: string | undefined): number {
  const pairings = manage !== null && (tab ?? defaultTab(manage)) === 'round';
  const open = pairings && livePods(manage.tournament).some(pod => podProgress(pod, manage.pending).open > 0);
  return consoleEvery(pairings, open);
}

export function ManageEvent(props: { code: string }) {
  const [params, setParams] = useSearchParams<{ invite?: string; tab?: string }>();
  const state = createManage(() => props.code);
  const [joinError, setJoinError] = createSignal<string | null>(null);
  const user = () => latestValue(session)?.user;
  const navigate = useNavigate();
  // The account as first known here: someone who arrived signed in and then leaves goes home, not to the event's page.
  const arrived = createMemo(first => (first === undefined ? user() : first));
  // Without an invite, someone who arrived signed out, or is off the staff, is sent to the event's own page.
  createEffect(() => {
    if (!params.invite && (arrived() === null || (user() && state.loadError()?.status === 403))) {
      navigate(`/t/${props.code}`, { replace: true });
    }
  });

  /**
   * An invite link joins the staff first, which takes the account; the event is then read as staff.
   * Once it let them in, the link's token leaves the address, and the address without it reads the event.
   */
  async function join(code: string, invite: string) {
    const joined = await joinStaff(code, invite).then(
      () => true,
      (err: unknown) => setJoinError(errorText(err))
    );
    if (joined === true) {
      setParams({ invite: undefined }, { replace: true });
    } else {
      await state.load();
    }
  }

  // Without an invite the event is read at once, beside the account: the server says who may.
  // Someone signed in, not each answer about them: a kept session read again must not join twice.
  const signedIn = createMemo(() => Boolean(user()));
  createEffect(() => {
    const { code } = props;
    const { invite } = params;
    if (invite && !signedIn()) {
      return;
    }
    // Untracked: the read looks at the copy it holds, and must not run again each time that copy changes.
    untrack(() => void (invite ? join(code, invite) : state.load()));
  });

  // Looks start once the event is in, since what it shows sets the first wait: 4 s on Pairings, not 30.
  // A memo, so a new copy of the event leaves the one schedule it has alone.
  const loaded = createMemo(() => state.data() !== null);
  createEffect(
    on(loaded, ready => {
      if (!ready) {
        return;
      }
      // One look at a time, waiting longer after each that fails, and at once when the tab is back in view.
      const polls = schedulePolls(
        () => state.load(),
        () => document.hidden,
        () => pollEvery(state.data(), params.tab)
      );
      const forget = lookOnReturn(polls);
      // Another tab waits longer between looks: coming back to Pairings looks at once rather than after that wait.
      createEffect(
        on(
          () => params.tab,
          () => polls.soon(),
          { defer: true }
        )
      );
      onCleanup(() => {
        polls.stop();
        forget();
      });
    })
  );

  createEffect(() => {
    document.title = pageTitle(state.data()?.tournament.info.name ?? props.code);
  });

  return (
    <SessionGate>
      {s => (
        <Show
          when={user()}
          fallback={
            <SignIn offer={s()} next={`/host/${props.code}${params.invite ? `?invite=${params.invite}` : ''}`} />
          }
        >
          <ErrorLine message={joinError()} />
          <Show
            when={state.data()}
            fallback={
              <Show when={state.loadError()} fallback={<Skeleton height='240px' />}>
                <Show
                  when={state.loadError()?.status === 401 || state.loadError()?.status === 403}
                  fallback={
                    <ErrorState
                      code={props.code}
                      title={t('Couldn’t load this event')}
                      line={
                        state.loadError()?.status === 0
                          ? t('Connection unavailable. Try again.')
                          : errorText(state.loadError())
                      }
                    >
                      <button type='button' class='btn btn-primary' onClick={() => void state.load()}>
                        {t('Try again')}
                      </button>
                    </ErrorState>
                  }
                >
                  <Refused message={t(state.loadError()?.message ?? '')} name={user()?.name} />
                  <button type='button' class='btn btn-secondary' onClick={() => void state.load()}>
                    {t('Try again')}
                  </button>
                </Show>
              </Show>
            }
          >
            {manage => (
              <>
                <LiveDataStatus data={state.freshness()} after={LATE_MS} onRetry={() => state.load()} />
                <Console state={state} manage={manage()} />
              </>
            )}
          </Show>
        </Show>
      )}
    </SessionGate>
  );
}
