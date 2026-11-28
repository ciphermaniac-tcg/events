/**
 * The link between a TOM-run event and the file TOM saves to.
 *
 * TOM pairs every round and keeps every result; the site follows its file.
 * Once linked, the page reads the file whenever TOM saves it and sends the
 * parsed event up if anything changed; nobody uploads anything. How long ago
 * TOM last saved leads the console's head, since what players see is only
 * as fresh as that save, and once a few saves have come in the head says how
 * often TOM saves (see lib/tournament/tomSaves.ts).
 *
 * Results entered on the site wait here until they are written into the
 * file. TOM keeps its own copy in memory and saves over the file, so writing
 * asks first, saying that TOM must be closed and the file reopened after
 * (see lib/tournament/tomLink.ts). The written file is not sent up: the
 * results stay pending on the site until a save of TOM's has them, so a TOM
 * left open that saves over them loses nothing here, and the head says so.
 * After a reload the browser may need permission again; until it has it, the
 * console holds off result entry, since the site can no longer see what TOM
 * has.
 *
 * Each sync names the copy of the event it follows on from, so a browser with
 * an older copy of the file cannot overwrite rounds another one synced: the
 * site refuses it, and the link waits to be reconnected, which replaces the
 * site's copy with this file on purpose, asked first. An upload of a file
 * saved before the site's copy came in asks the same.
 *
 * In the desktop app with TOM on for the computer, the app follows the file
 * TOM has open and the link reads it through the app instead (tomFile), with
 * the console's head the app's (NativeTom). Nothing is linked or written
 * there: a write downloads the file.
 *
 * The link's state lives in createTomLink, shared by the console's head
 * (TomStatus) and the TOM file row on the Settings tab (TomFileRow).
 */

import { createSignal, onCleanup, onMount, Show, untrack } from 'solid-js';
import type { TomApp, TomEvent } from '../../../shared/native/tomCommands';
import type { TomNote } from './NativeTom';
import { olderThan, revisionOf } from '../../../shared/tournament/revision';
import type { Tournament, TournamentInfo } from '../../../shared/tournament/types';
import type { PendingResult } from '../../../shared/tournament/view';
import { parseTdf } from './tdfReader';
import { ApiError, errorText, type Manage, syncTournament } from '../../lib/tournament/api';
import {
  canLinkFiles,
  ensurePermission,
  forgetHandle,
  pickTdf,
  readIfChanged,
  recallHandle,
  recallWrite,
  rememberHandle,
  rememberWrite,
  type TdfHandle,
  writeFile
} from '../../lib/tournament/tomLink';
import { fileTicks } from '../../lib/tournament/fileTicks';
import { bind, nativeTom, tomEventOf, unbindFileless } from '../../lib/native/bridge';
import { hasTom } from '../../lib/native/detect';
import { lazyChunk } from '../../lib/preloadRecovery';
import { autosaveMinutes, minutesSince, savesLate, withSave } from '../../lib/tournament/tomSaves';
import { downloadBlob } from '../../lib/download';
import { intlLocale, msg, t, tn } from '../../lib/i18n';
import { startsFor } from './RoundControls';
import { ConfirmAction, ConfirmDialog } from './ConfirmAction';
import { SettingRow } from './SettingControls';

/** Only the desktop app sends results into TOM itself; a browser never loads this. */
const NativeTom = lazyChunk(() => import('./NativeTom').then(m => ({ default: m.NativeTom })));

/**
 * What the desktop app's TOM head (NativeTom) says of each result entered on
 * the site that TOM's file lacks, for its row, by pod category, round and
 * table: on its way into TOM, waiting for TOM, or needing the organizer in
 * TOM. Empty everywhere else.
 */
export const [tomNotes, setTomNotes] = createSignal<ReadonlyMap<string, TomNote>>(new Map());

/** Takes a report staff accepted into what goes to TOM, while the desktop app's TOM head is up (NativeTom); null elsewhere. */
export const [tomAccept, setTomAccept] = createSignal<((result: PendingResult) => void) | null>(null);

/** 'none' before a file is linked (or on a browser that cannot hold one), 'reconnect' once following stops (see Lapse). */
export type LinkState = 'none' | 'reconnect' | 'watching';

/**
 * Why following the file stopped: the browser's permission to read it
 * lapsed, the file can't be read where it was (moved or deleted), another
 * copy of the event was synced since this one, or the file lacks players or
 * rounds the site's copy has.
 */
export type Lapse = 'permission' | 'unreadable' | 'conflict' | 'older';

/**
 * Where results written into the file stand: 'written' until a save of TOM's
 * comes in, then gone if that save has them, or 'overwritten' if TOM saved
 * over them, still open.
 */
export type WriteState = 'none' | 'written' | 'overwritten';

/** Why a read failed for good: the browser took back permission, or the file was moved or deleted. Null for anything else. */
function lapseOf(err: unknown): Lapse | null {
  if (!(err instanceof DOMException)) {
    return null;
  }
  if (err.name === 'NotAllowedError') {
    return 'permission';
  }
  return err.name === 'NotFoundError' ? 'unreadable' : null;
}

const resultKey = (result: Pick<PendingResult, 'pod' | 'round' | 'table'>) =>
  `${result.pod}:${result.round}:${result.table}`;

const STEP_FAILURES = {
  read: msg('Could not read the .tdf: {error}'),
  parse: msg('Could not parse the .tdf: {error}'),
  send: msg('Could not send the .tdf: {error}')
};

/**
 * Runs one step of following the file. A failure names the step, so the head
 * says whether the file could not be read, did not parse, or was not taken,
 * and keeps what failed as its cause.
 */
async function during<T>(step: keyof typeof STEP_FAILURES, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    throw new Error(t(STEP_FAILURES[step], { error: errorText(err) }), { cause: err });
  }
}

/**
 * In the desktop app, TOM's own file for the link: TOM's state there on each
 * look, and the file TOM has open, which the app reads, as a handle the link
 * follows (`follow`) while TOM is on, from the start again whenever TOM opens
 * another file. Each read is the app's snapshot, its bytes with their own
 * time. It is never written, so a write downloads the file.
 *
 * The file is taken only when it is the event's: by name and sanction ID, or
 * for an event without one, once the person has said in the app that it is
 * (`claim`); the sanction ID that file had then binds the event from then on.
 */
function createAppFile(
  code: string,
  follow: (file: TdfHandle | null) => void,
  following: () => TdfHandle | null,
  info: () => TournamentInfo
) {
  // Published only when it changes, so nothing that reads it reruns on every look.
  const [app, setApp] = createSignal<TomApp | null>(null, {
    equals: (last, next) => JSON.stringify(last) === JSON.stringify(next)
  });
  /** Moves on when the event's binding does, so the sends that read it read it again. */
  const [bound, setBound] = createSignal(0);
  const tom = hasTom() ? nativeTom() : null;
  let snap = { modified: 0, text: '' };
  let source = 0;
  /** The file the person was asked about and didn't take, so they are asked once for it. */
  let refused = -1;
  /** TOM's file is refused as not this event's, or not taken yet, so nothing can go into TOM until that changes. */
  const [wrong, setWrong] = createSignal(false);
  const file: TdfHandle = {
    get name() {
      return app()?.file?.name ?? '';
    },
    getFile: async () => {
      snap = (await tom?.read(snap.modified, source)) ?? snap;
      return { lastModified: snap.modified, text: () => Promise.resolve(snap.text) } as unknown as File;
    },
    createWritable: () => Promise.reject(new Error('read only')),
    queryPermission: ({ mode }) => Promise.resolve(mode === 'read' ? 'granted' : 'denied')
  };
  /** The event as TOM must have it open; null until an event without a sanction ID is bound. */
  const event = (info: TournamentInfo): TomEvent | null => {
    bound();
    const found = tomEventOf(info, code);
    // Bound to a file without a sanction ID: sends name that file, so the app refuses them once TOM opens another.
    return found?.sanctionId === '' ? { ...found, source } : found;
  };
  /** The event TOM must have open for results to go in, and a round to start; null until one without a sanction ID is bound. */
  const tomEvent = () => event(info());
  // eslint-disable-next-line solid/reactivity -- read when the clock starts, in the press's handler
  startsFor(tomEvent);
  onCleanup(() => startsFor(() => null));
  return {
    /** TOM on this computer, as the app last said; null outside the app, and until it answers. */
    app,
    /** What the console's TOM head reads of it (NativeTom's NativeLink). */
    forLink: { app, tomEvent, wrongFile: wrong },
    turnOn: () => tom?.turnOn(),
    isFile: (handle: TdfHandle | null) => handle === file,
    /** TOM closed or reopening after its file was refused as another event's: that is no longer what TOM has open. */
    refusedAndClosed: () => wrong() && app()?.tom !== 'open',
    /** Whether TOM's file is taken as the event's: false while the person has said not now, until TOM opens a file again. */
    claim: async (found: TournamentInfo) => {
      const want = tomEvent();
      const named = found.name === info().name;
      if (named && !want) {
        // Asked once each time TOM opens the file: Cancel is not now, so the head waits on it as on any file not followed.
        if (refused === source || !(await tom?.confirmEvent(source))) {
          refused = source;
          setWrong(true);
          return false;
        }
        bind(code, found.sanctionId);
        setBound(n => n + 1);
        return true;
      }
      // A name fixed on either side is asked about again.
      const ok = named && found.sanctionId === want?.sanctionId;
      setWrong(!ok);
      if (!ok) {
        throw new Error(t('TOM has {name} open, not this event', { name: found.name }));
      }
      return true;
    },
    /** Follows TOM's file once TOM is on and has one open, and stops once TOM is off or has none. */
    look: async () => {
      const next = (await tom?.state().catch(() => null)) ?? null;
      setApp(next);
      const found = next?.on ? next.file : null;
      if (!found || found.source !== source) {
        setWrong(false);
      }
      if (found && (following() !== file || found.source !== source)) {
        ({ source } = found);
        unbindFileless(code);
        setBound(n => n + 1);
        snap = { modified: 0, text: '' };
        follow(file);
      } else if (!found && following() === file) {
        follow(null);
      }
    }
  };
}

/** What the console's TOM head reads of its copy of the event: the results entered here, and players' reports. */
const eventOf = (props: { manage: () => Manage }) => ({
  pending: () => props.manage().pending.length,
  results: () => props.manage().pending,
  reports: () => props.manage().reports,
  settles: () => props.manage().settings.agreedReportsSettle,
  tournament: () => props.manage().tournament
});

/**
 * `onSynced` takes the console's new copy of the event when a sync answered
 * with one, and asks for it again when one was refused.
 */
export function createTomLink(props: { manage: () => Manage; onSynced: (answer?: Manage) => Promise<unknown> }) {
  const [handle, setHandle] = createSignal<TdfHandle | null>(null);
  const [state, setState] = createSignal<LinkState>('none');
  const [lapse, setLapse] = createSignal<Lapse>('permission');
  /** Stops following the file until it is reconnected, saying why. */
  const pause = (why: Lapse) => {
    setLapse(why);
    setState('reconnect');
  };
  const [error, setError] = createSignal<string | null>(null);
  /** When TOM saved the file, as its modified times, oldest first. */
  const [saves, setSaves] = createSignal<number[]>([]);
  /** The time the head counts from, moved on with each look at the file. */
  const [now, setNow] = createSignal(Date.now());
  const code = () => props.manage().code;
  // A write made before a reload, or in another tab, is still waiting on TOM.
  const [writeState, setWriteState] = createSignal<WriteState>(
    untrack(() => (recallWrite(code()) ? 'written' : 'none'))
  );
  let lastModified = 0;
  let lastSent = '';
  /** The revision this browser's last sync left; null until it has synced, when the console's copy is the base. */
  let synced: string | null = null;
  /** Whether the organizer chose to replace the site's copy with the file, however old (see stale). */
  let replacing = false;
  let reading = false;
  /** A refresh asked for while a read was under way, done once that read ends. */
  let again = false;
  /** Whether the file as read is the one this browser last wrote, which is no save of TOM's. */
  const ownWrite = (modified: number) => recallWrite(code())?.at === modified;
  /** TOM's file instead, in the desktop app with TOM on there. */
  const native = createAppFile(untrack(code), followApp, handle, () => props.manage().tournament.info);

  /** Follows TOM's file through the app from the start, or stops; looked at within each read, so a switch never lands mid-read. */
  function followApp(next: TdfHandle | null) {
    restart();
    setError(null);
    setHandle(next);
    setState(next ? 'watching' : 'none');
  }

  /** Starts over from the console's copy: the next read sends the file whatever it holds. */
  function restart() {
    synced = null;
    replacing = false;
    lastModified = 0;
    lastSent = '';
    setSaves([]);
  }

  /**
   * Whether a file read before this browser has synced lacks rounds or
   * results the site's copy has (see olderThan): an older copy, which would
   * replace newer rounds unseen, as an older upload asks first (see UploadButton).
   */
  function stale(parsed: Tournament): boolean {
    return synced === null && !replacing && olderThan(parsed, props.manage().tournament);
  }

  /**
   * Sends the parsed file if it differs from what was last sent; false when it was stale, and following paused, or TOM's file isn't taken.
   * A file the organizer uploaded (`force`) always goes: UploadButton asked first if it was older.
   */
  async function push(text: string, force = false): Promise<boolean> {
    const parsed = await during('parse', async () => parseTdf(text));
    if (native.isFile(handle()) && !(await native.claim(parsed.info))) {
      return false;
    }
    const json = JSON.stringify(parsed);
    if (force || json !== lastSent) {
      const base = synced ?? (await revisionOf(props.manage().tournament));
      if (!force && stale(parsed)) {
        pause('older');
        return false;
      }
      const event = code();
      const answer = await during('send', () => syncTournament(event, parsed, base, force).catch(conflicted));
      synced = answer.revision;
      lastSent = json;
      await props.onSynced(answer);
    }
    return true;
  }

  /**
   * Another copy was synced since this one: stop following the file until the
   * organizer reconnects it. Without a linked file, the next upload replaces
   * the copy the console now shows.
   */
  async function conflicted(err: unknown): Promise<never> {
    if (err instanceof ApiError && err.status === 409) {
      restart();
      // Reconnecting replaces the site's copy with the file as it is, a write of this browser's too.
      rememberWrite(code(), null);
      setWriteState('none');
      if (handle()) {
        pause('conflict');
      }
      await props.onSynced();
    }
    throw err;
  }

  /** After a save of TOM's: whether it has the results last written, or TOM saved over them. */
  function settleWrite() {
    const written = recallWrite(code());
    if (!written) {
      // Another tab on the same file settled it first.
      setWriteState(state => (state === 'written' ? 'none' : state));
      return;
    }
    rememberWrite(code(), null);
    const left = props.manage().pending.some(result => written.results.includes(resultKey(result)));
    setWriteState(left ? 'overwritten' : 'none');
  }

  async function readOnce(current: TdfHandle, force: boolean) {
    try {
      const read = await during('read', () => readIfChanged(current, force ? 0 : lastModified));
      // The file as this page wrote it holds the results still pending here: it goes up with TOM's next save.
      if (read && !ownWrite(read.lastModified)) {
        // A stale file, or one not taken yet, is left unread, so the next look reads it again.
        if (!(await push(read.text))) {
          setError(null);
          return;
        }
        setSaves(saves => withSave(saves, read.lastModified));
        settleWrite();
      }
      lastModified = read?.lastModified ?? lastModified;
      setError(null);
    } catch (err) {
      // TOM may be halfway through a save, or the site slow to answer; the next look tries again.
      // A file the page may no longer read, or that is gone, will not come back on its own.
      const lost = err instanceof Error ? lapseOf(err.cause) : null;
      if (lost) {
        pause(lost);
      }
      setError(errorText(err));
    }
  }

  async function tick(force = false) {
    setNow(Date.now());
    if (reading) {
      // Dropping a refresh here would leave the organizer looking at a button that did nothing.
      again ||= force;
      return;
    }
    reading = true;
    try {
      await native.look();
      // The refusal of another event's file goes once TOM closes; the file is checked again once TOM is open.
      const current = native.refusedAndClosed() ? setError(null) : handle();
      // An ended event takes no copy of the file (see sync.ts); once reopened, the next look reads what TOM saved meanwhile.
      if (current && state() === 'watching' && !props.manage().settings.finished) {
        await readOnce(current, force);
      }
    } finally {
      reading = false;
    }
    if (again) {
      again = false;
      await tick(true);
    }
  }

  async function watch(next: TdfHandle, ask: boolean) {
    setHandle(next);
    const granted = await ensurePermission(next, 'read', ask);
    if (!granted) {
      pause('permission');
      return;
    }
    setState('watching');
    await tick();
  }

  onMount(() => {
    // eslint-disable-next-line solid/reactivity -- read on each beat: with TOM on in the app, TOM in front hides the console, whose own looks stop, so the beat reads the event then
    onCleanup(fileTicks(() => void tick().then(() => document.hidden && native.app()?.on && props.onSynced())));
    void (async () => {
      // With TOM on in the app, its own file is followed, never a file this browser linked before.
      await tick();
      const remembered = canLinkFiles() && !native.app()?.on ? await recallHandle(code()) : null;
      if (remembered) {
        await watch(remembered, false);
      }
    })();
  });

  const refresh = () => tick(true);

  async function link() {
    try {
      const picked = await pickTdf();
      // Remembering only saves picking the file again after a reload; a browser that cannot keep it still follows it.
      await rememberHandle(code(), picked).catch(() => undefined);
      restart();
      await watch(picked, true);
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setError(errorText(err));
      }
    }
  }

  async function unlink() {
    setHandle(null);
    setState('none');
    setSaves([]);
    await forgetHandle(code()).catch(() => undefined);
  }

  async function upload(file: File) {
    try {
      // A manually chosen snapshot replaces automatic following only after its import succeeds.
      await readDone();
      reading = true;
      await push(await file.text(), true);
      await unlink();
      setError(null);
    } catch (err) {
      setError(errorText(err));
    } finally {
      reading = false;
    }
  }

  /** Waits out a read under way, so its sync cannot land in the middle of a write. */
  const readDone = (): Promise<void> =>
    reading
      ? new Promise<void>(resolve => {
          setTimeout(resolve, 100);
        }).then(readDone)
      : Promise.resolve();

  /**
   * Writes the results entered here into TOM's file as it is now, not as the
   * site last saw it: TOM may have saved since, and that save goes up first.
   */
  async function writeInto(current: TdfHandle) {
    const { tdfText } = await import('../../lib/tournament/exportTdf');
    await readDone();
    reading = true;
    try {
      const file = await current.getFile();
      const text = await file.text();
      // Writing again before TOM has saved: the file is this browser's last write, which stays off the site.
      if (!ownWrite(file.lastModified) && !(await push(text))) {
        return;
      }
      const { pending } = props.manage();
      await writeFile(current, tdfText({ tournament: parseTdf(text), pending, finished: false }));
      rememberWrite(code(), { at: (await current.getFile()).lastModified, results: pending.map(resultKey) });
      setWriteState('written');
    } finally {
      reading = false;
    }
  }

  /** Writes the results into the linked file, or without one, downloads the file with them and NativeTom's `more` for TOM. */
  async function write(more: readonly PendingResult[] = []) {
    const current = handle();
    try {
      if (current && state() === 'watching' && (await ensurePermission(current, 'readwrite', true))) {
        await writeInto(current);
        return;
      }
      const { tournament, pending } = props.manage();
      const all = [...pending, ...more];
      const { tdfFilename, tdfText } = await import('../../lib/tournament/exportTdf');
      downloadBlob(
        new Blob([tdfText({ tournament, pending: all, finished: false })], { type: 'application/xml' }),
        tdfFilename(tournament)
      );
    } catch (err) {
      setError(errorText(err));
    }
  }

  return {
    state,
    fileName: () => handle()?.name ?? '',
    importedAt: () => props.manage().lastImportAt ?? null,
    error,
    ...eventOf(props),
    event: code,
    /** The site has stopped following the file TOM keeps, so time extensions and sends to TOM wait until it is reconnected. */
    locked: () => state() === 'reconnect',
    lapse,
    ...native.forLink,
    setNotes: setTomNotes,
    setAccept: (accept: ((result: PendingResult) => void) | null) => setTomAccept(() => accept),
    /** Asks the desktop app to turn TOM on for this computer, which the person answers there. */
    turnOn: () => native.turnOn()?.then(refresh, (err: unknown) => setError(errorText(err))),
    /** When TOM last saved the file this page follows, or null before the first read. */
    savedAt: () => saves().at(-1) ?? null,
    /** How often TOM saves, in minutes, once its saves show it. */
    autosave: () => autosaveMinutes(saves()),
    now,
    finished: () => props.manage().settings.finished,
    writeState,
    refresh,
    /** Follows the file again: asks for permission again, or for a file that can't be read, has it picked again. */
    reconnect: () => {
      const current = handle();
      if (lapse() === 'unreadable') {
        return link();
      }
      // Asked first (see Reconnect): the file goes up as it is.
      replacing = lapse() === 'conflict' || lapse() === 'older';
      return current ? watch(current, true) : Promise.resolve();
    },
    link,
    unlink,
    upload,
    write
  };
}

export type TomLink = ReturnType<typeof createTomLink>;

/** A time the head names, with its day. */
const dayAndTime = (at: number) =>
  new Date(at).toLocaleString(intlLocale(), { dateStyle: 'medium', timeStyle: 'short' });

/**
 * Uploading a .tdf replaces the site's copy with it, so a file last saved
 * before the site's copy was synced asks first.
 */
function UploadButton(props: { link: TomLink; label: string; class: string }) {
  const [older, setOlder] = createSignal<File | null>(null);
  const take = (file: File) => {
    const synced = props.link.importedAt();
    if (synced !== null && file.lastModified < synced) {
      setOlder(file);
    } else {
      void props.link.upload(file);
    }
  };
  return (
    <>
      <label class={props.class}>
        {props.label}
        <input
          type='file'
          accept='.tdf'
          class='sr-only'
          onChange={e => {
            const input = e.currentTarget;
            const file = input.files?.[0];
            if (file) {
              take(file);
            }
            input.value = '';
          }}
        />
      </label>
      <ConfirmDialog
        open={older() !== null}
        question={t('Replace the site’s copy with {file}?', { file: older()?.name ?? '' })}
        scope={t('The site’s copy was synced at {time}, after {file} was last saved.', {
          time: dayAndTime(props.link.importedAt() ?? 0),
          file: older()?.name ?? ''
        })}
        confirmLabel={t('Replace')}
        danger
        onConfirm={() => {
          const file = older();
          if (file) {
            void props.link.upload(file);
          }
        }}
        onClose={() => setOlder(null)}
      />
    </>
  );
}

/** How long ago TOM saved, in whole minutes. */
function savedAgo(now: number, at: number): string {
  const minutes = minutesSince(now, at);
  if (minutes < 1) {
    return t('Saved by TOM just now');
  }
  return tn(minutes, 'Saved by TOM {n} min ago', 'Saved by TOM {n} min ago');
}

/** The line under the save: what needs doing about written results, or how often TOM saves. */
function SavedNote(props: { link: TomLink; at: number | null; late: boolean }) {
  const time = () =>
    props.at === null ? '' : new Date(props.at).toLocaleTimeString(intlLocale(), { timeStyle: 'short' });
  const every = () => props.link.autosave();
  return (
    <Show
      when={props.link.writeState() === 'none'}
      fallback={
        <small class={props.link.writeState() === 'written' ? 'is-written' : 'is-overwritten'} role='status'>
          {props.link.writeState() === 'written'
            ? t('Results written · reopen the .tdf in TOM')
            : t('TOM saved over the written results')}
        </small>
      }
    >
      <small>
        <Show when={every()} fallback={time()}>
          {minutes => (
            <Show when={props.late} fallback={`${time()} · ${t('TOM saves about every {n} min', { n: minutes() })}`}>
              {t('TOM usually saves every {n} min', { n: minutes() })}
            </Show>
          )}
        </Show>
      </small>
    </Show>
  );
}

/** What the head says of the file once following it stops, by why. */
const LAPSE_LINES: Record<Lapse, string> = {
  permission: msg('{file} needs access again'),
  unreadable: msg('{file} can’t be read'),
  conflict: msg('Another device synced this event'),
  older: msg('{file} is older than the site’s copy')
};

/**
 * When TOM last saved, and how often it does; marigold once TOM has gone two
 * beats without a save. Results written before a reload are waiting on TOM
 * before this page has seen it save, so they show without a save.
 */
function Saved(props: { link: TomLink; lost: boolean }) {
  // An ended event reads no more of the file, so TOM going quiet then says nothing.
  const late = () => {
    const at = props.link.savedAt();
    return (
      at !== null && !props.lost && !props.link.finished() && savesLate(props.link.now(), at, props.link.autosave())
    );
  };
  return (
    <Show when={props.link.savedAt() !== null || props.link.writeState() !== 'none'}>
      <span class='tm-saved' classList={{ 'is-late': late() }}>
        <Show when={props.link.savedAt()}>
          {at => <span class='tm-saved-ago'>{savedAgo(props.link.now(), at())}</span>}
        </Show>
        <Show
          when={!props.lost}
          fallback={<small>{t(LAPSE_LINES[props.link.lapse()], { file: props.link.fileName() })}</small>}
        >
          <SavedNote link={props.link} at={props.link.savedAt()} late={late()} />
        </Show>
      </span>
    </Show>
  );
}

const WRITE_WARNING = msg(
  'Writing replaces the .tdf. Close the event in TOM first, then reopen the .tdf in TOM once it’s written. If TOM is still open, its next save overwrites these results.'
);

/**
 * Writing the results TOM does not have into its file. Writing asks first,
 * in a panel under the button, since TOM must be closed for the write to
 * last; without a linked file, the results download at once.
 */
function WriteResults(props: { link: TomLink }) {
  const [asking, setAsking] = createSignal(false);
  let trigger: HTMLButtonElement | undefined;
  const back = () => {
    setAsking(false);
    queueMicrotask(() => trigger?.focus());
  };
  const watching = () => props.link.state() === 'watching';
  return (
    <span class='tm-write'>
      <button
        ref={el => (trigger = el)}
        type='button'
        class='btn btn-secondary'
        aria-expanded={watching() ? asking() : undefined}
        onClick={() => (watching() ? setAsking(!asking()) : void props.link.write())}
      >
        {watching()
          ? tn(props.link.pending(), 'Write {n} result to .tdf', 'Write {n} results to .tdf')
          : tn(props.link.pending(), 'Download {n} result to .tdf', 'Download {n} results to .tdf')}
      </button>
      <Show when={asking() && watching()}>
        <div
          class='tm-write-ask'
          role='group'
          aria-label={t('Write results to the .tdf')}
          onKeyDown={event => {
            if (event.key === 'Escape') {
              back();
            }
          }}
        >
          <p>{t(WRITE_WARNING)}</p>
          <span class='tm-write-acts'>
            <button type='button' class='btn btn-ghost tm-small' onClick={back}>
              {t('Cancel')}
            </button>
            <button
              type='button'
              class='btn btn-primary tm-small'
              ref={el => queueMicrotask(() => el.focus())}
              onClick={() => {
                back();
                void props.link.write();
              }}
            >
              {t('TOM is closed, write')}
            </button>
          </span>
        </div>
      </Show>
    </span>
  );
}

/** What the head's one button does to follow the file again, by why it stopped. */
const LAPSE_ACTIONS: Record<Lapse, string> = {
  permission: msg('Allow access to {file}'),
  unreadable: msg('Pick {file} again'),
  conflict: msg('Reconnect {file}'),
  older: msg('Reconnect {file}')
};

/**
 * Following the file again. Permission or a file to pick again goes at
 * once; after a conflict, reconnecting replaces the copy another device
 * synced, so it asks first, saying when that copy came in. An older file
 * asks too, saying what it lacks.
 */
function Reconnect(props: { link: TomLink }) {
  const file = () => props.link.fileName();
  const label = () => t(LAPSE_ACTIONS[props.link.lapse()], { file: file() });
  const scope = () =>
    props.link.lapse() === 'older'
      ? t('{file} is missing rounds or results the site’s copy has. Reconnecting replaces the site’s copy with it.', {
          file: file()
        })
      : t(
          'Another device synced this event at {time}. Reconnecting replaces that copy with {file} from this computer.',
          { time: dayAndTime(props.link.importedAt() ?? 0), file: file() }
        );
  return (
    <Show
      when={props.link.lapse() === 'conflict' || props.link.lapse() === 'older'}
      fallback={
        <button type='button' class='btn btn-primary' onClick={() => void props.link.reconnect()}>
          {label()}
        </button>
      }
    >
      <ConfirmAction
        class='btn btn-primary'
        label={label()}
        question={t('Replace the site’s copy with {file}?', { file: file() })}
        scope={scope()}
        confirmLabel={t('Replace')}
        danger
        onConfirm={() => void props.link.reconnect()}
      />
    </Show>
  );
}

/**
 * The console's head for a TOM event: the results TOM does not have yet,
 * then when TOM last saved. A lost file makes following it again the one
 * thing to do; a browser with no file linked offers linking or uploading one.
 * The desktop app offers turning TOM on, and once it is on, the head is the
 * app's (NativeTom).
 */
export function TomStatus(props: { link: TomLink }) {
  const link = () => props.link;
  return (
    <span class='tm-next-acts tm-tom-status'>
      <Show
        when={!link().app()?.on}
        fallback={
          <>
            <NativeTom link={link()} />
            <Show when={link().state() === 'reconnect'}>
              <Reconnect link={link()} />
            </Show>
          </>
        }
      >
        <Show when={link().pending() > 0 && link().state() !== 'reconnect'}>
          <WriteResults link={link()} />
        </Show>
        <Saved link={link()} lost={link().state() === 'reconnect'} />
        <Show when={link().state() === 'reconnect'}>
          <Reconnect link={link()} />
        </Show>
        <Show when={hasTom()}>
          <button type='button' class='btn btn-secondary' onClick={() => void link().turnOn()}>
            {navigator.userAgent.includes('Mac') ? t('Use TOM on this Mac') : t('Use TOM on this computer')}
          </button>
        </Show>
        <BrowserFile link={link()} />
      </Show>
    </span>
  );
}

/** Without a file, a browser links or uploads one. */
function BrowserFile(props: { link: TomLink }) {
  const link = () => props.link;
  return (
    <Show when={link().state() === 'none'}>
      <Show when={canLinkFiles()}>
        <button type='button' class='btn btn-secondary' onClick={() => void link().link()}>
          {t('Link .tdf file')}
        </button>
      </Show>
      <UploadButton link={link()} label={t('Upload .tdf')} class='btn btn-secondary' />
    </Show>
  );
}

const MODES: Record<LinkState, string> = {
  none: msg('Not linked'),
  watching: msg('Following'),
  reconnect: msg('Following paused')
};

/**
 * The file on the Settings tab: which one, and when it was last imported,
 * with reading it again, uploading another or unlinking it. Linking one, or
 * reconnecting it, is the head's (TomStatus).
 */
export function TomFileRow(props: { link: TomLink }) {
  const link = () => props.link;
  return (
    <SettingRow label={t('TOM file')}>
      <Show when={link().app()?.on} fallback={<LinkedFile link={link()} />}>
        <span class='tm-file-line'>
          <strong>{t(MODES[link().state()])}</strong>
          <Show when={link().fileName()}>
            <span> · {link().fileName()}</span>
            <span class='muted'> · {link().app()?.tom === 'open' ? t('as TOM saves it') : t('waiting for TOM')}</span>
          </Show>
        </span>
      </Show>
    </SettingRow>
  );
}

/** The file a browser links, with its own controls. */
function LinkedFile(props: { link: TomLink }) {
  const link = () => props.link;
  return (
    <span class='tm-set-inline'>
      <span class='tm-file-line'>
        <strong>{t(MODES[link().state()])}</strong>
        <Show when={link().fileName()}>
          <span> · {link().fileName()}</span>
        </Show>
        {/* Events imported before the time was recorded say nothing rather than guess. */}
        <Show when={link().importedAt()}>
          {at => (
            <span class='muted'>
              {' '}
              ·{' '}
              {t('Last imported {time}', {
                time: new Date(at()).toLocaleString(intlLocale(), { dateStyle: 'medium', timeStyle: 'medium' })
              })}
            </span>
          )}
        </Show>
        <Show when={!canLinkFiles() && !hasTom()}>
          <span class='muted'> · {t('This browser cannot follow files')}</span>
        </Show>
      </span>
      <Show when={link().state() === 'watching'}>
        <button type='button' class='btn btn-secondary tm-small' onClick={() => void link().refresh()}>
          {t('Refresh .tdf')}
        </button>
        <UploadButton link={link()} label={t('Upload a .tdf instead')} class='btn btn-ghost tm-small' />
        <button type='button' class='btn btn-ghost tm-small' onClick={() => void link().unlink()}>
          {t('Unlink file')}
        </button>
      </Show>
    </span>
  );
}
