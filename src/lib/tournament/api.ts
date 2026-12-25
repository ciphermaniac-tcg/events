/**
 * The tournament and account endpoints, as typed calls. Every call reports
 * failure as a thrown ApiError carrying the server's message, which the pages
 * show as-is: the functions word their errors for people.
 */

import type { RequestAnswer, RequestKind } from '../../../shared/tournament/requests';
import { keepBrowserMemory, readBrowserMemory } from './browserMemory';
import type { DataHolds, ExportPart, WipePart } from '../../../shared/accounts/myData';
import type { AccountRole } from '../../../shared/accounts/roles';
import type { HistoryEntry, MyStore, PublicProfile } from '../../../shared/accounts/types';
import type { ProfileLinks, ProfilePreferences } from '../../../shared/accounts/profile';
import type { Command } from '../../../shared/tournament/commands';
import type { DeckCheckEntry, DeckCheckInput } from '../../../shared/tournament/deckChecks';
import type { PenaltyNoteEntry, PenaltyNoteInput } from '../../../shared/tournament/penaltyNotes';
import type { ApproverRole, CorrectionEntry, CorrectionRequest } from '../../../shared/tournament/corrections';
import type { StaffAccount } from '../../../shared/tournament/staffRecords';
import { tomDateTime } from '../../../shared/tournament/divisions';
import type { CheckMark } from '../../../shared/tournament/checkins';
import type { PlayerClaim } from '../../../shared/tournament/identify';
import type { PlayerProfile } from '../../../shared/tournament/profile';
import type { ReturningPlayer } from '../../../shared/tournament/returningPlayers';
import type { PlayerResult, ShownMatch } from '../../../shared/tournament/reports';
import type { EventType, Tournament } from '../../../shared/tournament/types';
import {
  copyNow,
  type Decklist,
  type DeckMode,
  type Manage,
  type MyRegistration,
  type OpenList,
  type PublishedView,
  publishedViewKey,
  type Registration,
  type StaffMember,
  type TournamentSettings,
  type TournamentSummary,
  type TournamentView
} from '../../../shared/tournament/view';
import { EVENTS_DATA_ORIGIN } from '../constants';
import { msg, t, translateMessage } from '../i18n';

export type { Decklist, HistoryEntry, Manage, PublicProfile, Registration, StaffMember, TournamentSummary };

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** The server's whole answer, for the few errors that say more than a message. */
    readonly body: Record<string, unknown> | null = null
  ) {
    super(message);
  }
}

const UNREACHABLE = msg('Couldn’t reach the site. Check your connection.');
const TOO_SLOW = msg('The site took too long to answer');
const SERVER_FAILED = msg('The site hit an error.');

/** What to say instead of the browser's words, for a call that never got an answer or one that failed without a reason. */
function unexplained(err: Error): string | null {
  if (err instanceof ApiError) {
    return err.status >= 500 && typeof err.body?.error !== 'string' ? SERVER_FAILED : null;
  }
  return err.name === 'TimeoutError' ? TOO_SLOW : null;
}

/**
 * fetch's own rejection when no answer came ("Failed to fetch", "Load failed"
 * and the like, all TypeErrors), as an ApiError with no status that says so.
 * Only fetch's: a TypeError from a bug elsewhere keeps its own words. A
 * timeout or an abort passes as it is.
 */
const unanswered = (err: unknown) => (err instanceof TypeError ? new ApiError(UNREACHABLE, 0) : err);

/** What a failed call says, for the pages to show as-is: the server's English in the language shown. */
export const errorText = (err: unknown): string =>
  err instanceof Error ? translateMessage(unexplained(err) ?? err.message) : String(err);

export interface Me {
  id: string;
  /** What the site calls the account: its real name, or its username without one. */
  name: string;
  handle: string;
  avatar: string | null;
  popId: string | null;
  firstName: string | null;
  lastName: string | null;
  birthDate: string | null;
  role: AccountRole | null;
  /** Whether the account's history is public at /u/<handle>. */
  publicProfile: boolean;
  /** Which name the public profile shows. */
  profileName: 'real' | 'handle';
  providers: Provider[];
  /** The stores the account belongs to, and as what. */
  stores: MyStore[];
}

export type Provider = 'google' | 'discord' | 'dev' | 'clerk';
export type OAuthProvider = 'google' | 'discord';

export interface Session {
  user: Me | null;
  providers: Provider[];
  /** Clerk's publishable key, when username and password sign-in is offered. */
  clerkKey?: string | null;
}

/** What the sign-in box needs of the session: the ways in, and Clerk's key when username sign-in is one. */
export type SignInOffer = Pick<Session, 'providers' | 'clerkKey'>;

type ListOwner = Pick<PlayerProfile, 'popId' | 'firstName' | 'lastName'>;

/** What proves a list is the asker's: the device's token, or a sanctioned event's birth year. */
interface ListProof {
  token?: string;
  birthYear?: string;
}

/** Who a list belongs to, as a query string: the Player ID, or the name at an unsanctioned event; then its proof. */
function listOwner(profile: ListOwner, proof: ListProof = {}): string {
  // All three go: the server reads the Player ID at a sanctioned event and the name at any other.
  const query = new URLSearchParams({ popId: profile.popId, firstName: profile.firstName, lastName: profile.lastName });
  if (proof.token) {
    query.set('token', proof.token);
  }
  if (proof.birthYear) {
    query.set('birthYear', proof.birthYear);
  }
  return query.toString();
}

/** How long a request may go without a byte of its answer arriving before it is given up. */
export const STALLED_MS = 15_000;

/** The parts as one. A Blob would do, but Safari reads one through a request of its own. */
function joined(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const whole = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.length;
  }
  return whole;
}

/**
 * fetch, with its whole answer in hand. It is given up once nothing has
 * arrived for STALLED_MS, however long it has taken in all: on a weak signal
 * a slow answer still arriving would only be asked for again, and take as long.
 */
async function fetchWhole(url: string, init: RequestInit): Promise<Response> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const moved = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stop.abort(new DOMException('', 'TimeoutError')), STALLED_MS);
  };
  moved();
  try {
    const response = await fetch(url, { signal: stop.signal, ...init });
    moved();
    const reader = response.body?.getReader();
    const parts: Uint8Array<ArrayBuffer>[] = [];
    for (let part = await reader?.read(); part?.value; part = await reader?.read()) {
      moved();
      parts.push(part.value);
    }
    return new Response(parts.length ? joined(parts) : null, response);
  } catch (err) {
    throw stop.signal.aborted && !init.signal ? stop.signal.reason : err;
  } finally {
    clearTimeout(timer);
  }
}

/** Hands over, once, the read index.html started for this URL before this code loaded, if still fresh. */
type EarlyRead = { cmE?: (url: string) => Promise<Response> | null };

const wholeAnswer = (url: string, init: RequestInit): Promise<Response> =>
  (init.method ? null : (globalThis as EarlyRead).cmE?.(url)) ?? fetchWhole(url, init);

const failed = (status: number, body: ({ error?: string } & Record<string, unknown>) | null = null) =>
  new ApiError(body?.error ?? t('Request failed ({status})', { status }), status, body);

/** A call that answered ok, or the ApiError it failed with. */
async function answer(path: string, init: RequestInit): Promise<Response> {
  const response = await wholeAnswer(path, {
    ...init,
    credentials: 'same-origin',
    headers: typeof init.body === 'string' ? { 'Content-Type': 'application/json' } : undefined
  }).catch((err: unknown) => {
    throw unanswered(err);
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as ({ error?: string } & Record<string, unknown>) | null;
    throw failed(response.status, body);
  }
  return response;
}

/** One call to the functions: a JSON body (see `json`) is sent as JSON; a file goes as it is. */
export async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await answer(path, init);
  // An answer nobody can read is still one: not to be taken for a lost signal.
  const unread = () => Promise.reject(failed(response.status));
  return (response.status === 204 ? null : await response.json().catch(unread)) as T;
}

export const json = (method: string, body: unknown): RequestInit => ({ method, body: JSON.stringify(body) });

export const fetchSession = () => call<Session>('/api/me');

export const saveProfile = (profile: PlayerProfile) => call<{ user: Me }>('/api/me', json('PUT', profile));
export const saveHandle = (handle: string) => call<{ user: Me }>('/api/me', json('PATCH', { handle }));

/** A username and name, each left empty to skip it (functions/lib/accounts/setup.ts), and at sign-in a Player ID. */
export interface AccountSetup {
  handle: string;
  firstName: string;
  lastName: string;
  popId?: string;
}

/** Saves what a sign-in asked of an account missing it; nothing given is "Not now". */
export const setUpAccount = (setup: AccountSetup | Record<string, never>) =>
  call<{ user: Me }>('/api/me/setup', json('POST', setup));

/** The parts asked for of what the site keeps on the account, as a Markdown file and the name it saves under. */
export async function exportData(parts: readonly ExportPart[]): Promise<{ file: Blob; name: string }> {
  const response = await answer(`/api/me/data?parts=${parts.join(',')}`, {});
  const name = /filename="([^"]+)"/u.exec(response.headers.get('Content-Disposition') ?? '')?.[1];
  return { file: await response.blob(), name: name ?? 'ciphermaniac.md' };
}

/** What would hold up a wipe of organizer history or a deletion now, read before either is asked for. */
export const fetchDataHolds = () => call<DataHolds>('/api/me/data?holds');

/** Wipes the parts asked for; a 409 carries a DataRefusal (shared/accounts/myData.ts) in its body. */
export const wipeData = (parts: readonly WipePart[]) => call<{ user: Me }>('/api/me/data', json('POST', { parts }));

/** Deletes the account, confirmed by its username typed out; a 409 carries a DataRefusal. */
export const deleteAccount = (confirm: string) => call<null>('/api/me', json('DELETE', { confirm }));

export const signOut = () => call<null>('/api/auth/logout', { method: 'POST' });

export type OwnHistory = Pick<PublicProfile, 'entries' | 'activity'>;

/** The signed-in account's History, newest first, and the events it ran or staffed. */
export const fetchHistory = () => call<OwnHistory>('/api/history');
export const fetchProfilePreferences = () => call<ProfilePreferences>('/api/me/profile');
export const saveProfileLinks = (links: ProfileLinks) =>
  call<{ links: ProfileLinks }>('/api/me/profile', json('PUT', { links }));

/** A public profile by its username; not found while its account keeps it off. */
export const fetchProfile = (handle: string) => call<PublicProfile>(`/api/profiles/${encodeURIComponent(handle)}`);

/** Turns the account's public profile on or off; its address stays its username either way. */
export const setPublicProfile = (on: boolean) => call<{ user: Me }>('/api/me', json('PATCH', { publicProfile: on }));

/** Which name the public profile shows. */
export const setProfileName = (profileName: Me['profileName']) =>
  call<{ user: Me }>('/api/me', json('PATCH', { profileName }));

export function signInUrl(provider: Provider, next: string, name?: string): string {
  const query = new URLSearchParams({ next, ...(name ? { name } : {}) });
  return `/api/auth/login/${provider}?${query}`;
}

/** Links another sign-in to the account, then comes back to `next`. */
export function linkUrl(provider: OAuthProvider, next = '/settings'): string {
  return `/api/auth/login/${provider}?${new URLSearchParams({ next, link: '1' })}`;
}

export const listTournaments = () => call<{ tournaments: TournamentSummary[] }>('/api/tournaments');

/** What the setup asks before a Swiss event starts; the settings left out keep their defaults. */
export interface SwissSetup {
  name: string;
  roundTime: number;
  eventType?: EventType;
  settings?: Partial<TournamentSettings>;
  /** The store that runs it; null for the account's own. */
  store?: string | null;
  /** The organizer's own date, for an event set to no start time. */
  today?: string;
  /** The store's pokemon.com listing it starts from, by sanction ID. */
  sanctionId?: string;
}

export const createSwiss = (setup: SwissSetup) =>
  call<{ code: string }>('/api/tournaments', json('POST', { mode: 'swiss', ...setup }));

/** A TOM event, which only a store runs. */
export const createFromTdf = (tournament: Tournament, store: string | null, settings?: Partial<TournamentSettings>) =>
  call<{ code: string }>('/api/tournaments', json('POST', { mode: 'tom', tournament, settings, store }));

const base = (code: string) => `/api/tournaments/${encodeURIComponent(code)}`;

/**
 * The view published to R2 (see PublishedView), or null when it cannot be
 * read: not published yet, or a data origin that does not carry it. Revalidated
 * rather than cached, so a poll sees the edge's copy, which is seconds old; a
 * page reading an event that no longer changes may let the browser's cache
 * answer (`cache: 'default'`).
 */
export function fetchPublished(code: string, cache: RequestCache = 'no-cache'): Promise<PublishedView | null> {
  return early.take(code) ?? readPublished(code, { cache });
}

/** The same, always read afresh. A `signal` in `init` takes the place of giving up on a stalled read. */
export async function readPublished(
  code: string,
  init: RequestInit = { cache: 'no-cache' }
): Promise<PublishedView | null> {
  const url = `${EVENTS_DATA_ORIGIN}/${publishedViewKey(code)}`;
  const response = await wholeAnswer(url, init);
  return response.ok ? copyNow((await response.json()) as PublishedView) : null;
}

/** How long a read started ahead stays worth taking once answered: a page opened later reads afresh. */
const HEAD_START_MS = 15_000;

/**
 * One read started ahead of the page that takes it, by event code: taken
 * once, and only while under way or lately answered.
 */
function headStart<T>() {
  let held: { code: string; read: Promise<T>; answeredAt?: number } | null = null;
  const fresh = (code: string) =>
    held?.code === code && (held.answeredAt === undefined || Date.now() - held.answeredAt < HEAD_START_MS);
  return {
    start(code: string, read: () => Promise<T>): void {
      if (fresh(code)) {
        return;
      }
      const started: NonNullable<typeof held> = { code, read: read() };
      const answered = () => {
        started.answeredAt = Date.now();
      };
      started.read.then(answered, answered);
      held = started;
    },
    /** The read for this event, if fresh; another event's read is left for its page. */
    take(code: string): Promise<T> | null {
      if (held?.code !== code) {
        return null;
      }
      const read = fresh(code) ? held.read : null;
      held = null;
      return read;
    }
  };
}

const early = headStart<PublishedView | null>();

/**
 * Starts reading an event's published view while the code of the page that
 * shows it is still loading, or before its link is followed, so the two arrive
 * side by side; the page's first `fetchPublished` takes this read.
 */
export function preloadPublished(code: string): void {
  early.start(code, () => readPublished(code).catch(() => null));
}

/** The public view, or null when it has not changed since `since`. */
export const fetchView = (code: string, since?: number) =>
  call<TournamentView | null>(since ? `${base(code)}?since=${since}` : base(code));

const earlyManage = headStart<Manage | null>();

/**
 * Starts reading the console's copy while the console's code is still loading,
 * as `preloadPublished` does for the public page; the console's first
 * `fetchManage` takes this read, and its refusal too.
 */
export function preloadManage(code: string): void {
  earlyManage.start(code, () => {
    const read = call<Manage | null>(`${base(code)}/manage`);
    // The console takes the refusal when it asks; until then it is nobody's to report.
    read.catch(() => undefined);
    return read;
  });
}

/** The console's copy, or null when it has not changed since `since`. */
export function fetchManage(code: string, since?: number) {
  // Taken either way: a look for changes comes after the console's first read.
  const started = earlyManage.take(code);
  return (
    (since === undefined ? started : null) ??
    call<Manage | null>(since ? `${base(code)}/manage?since=${since}` : `${base(code)}/manage`)
  );
}

/** Sends one command, stamped with the venue's clock (see functions/lib/tournaments/commandContext.ts). */
export const sendCommand = (code: string, command: Command | readonly Command[]) =>
  call<Manage>(`${base(code)}/commands`, json('POST', { command, localTime: tomDateTime(new Date()) }));

export const findReturningPlayers = (code: string, query: string, signal: AbortSignal) =>
  call<{ players: ReturningPlayer[] }>(`${base(code)}/players?${new URLSearchParams({ q: query })}`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)])
  });

/** How long a sync may take before the link gives up on it and tries again. */
export const SYNC_TIMEOUT_MS = 30_000;

/**
 * Sends the parsed .tdf, taken only if the site still holds the copy `revision` names (see shared/tournament/revision.ts).
 * A sync that hangs is abandoned, so the link following TOM's file is not stuck waiting on it; one that landed
 * anyway is the copy the site holds when the link sends again, which the server takes as a match. A `manual`
 * upload, one the organizer chose, counts as an import even when the site already holds that copy.
 */
export async function syncTournament(code: string, tournament: Tournament, revision: string, manual = false) {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new ApiError(msg('The site took too long to answer'), 0)),
    SYNC_TIMEOUT_MS
  );
  try {
    return await call<Manage & { revision: string }>(`${base(code)}/sync`, {
      ...json('PUT', { tournament, base: revision, ...(manual ? { manual } : {}) }),
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }
}

export const setDeck = (code: string, playerId: string, archetype: string | null) =>
  call<Manage>(`${base(code)}/decks`, json('PUT', { playerId, archetype }));

export const saveSettings = (code: string, settings: Partial<TournamentSettings>) =>
  call<Manage>(`${base(code)}/settings`, json('PUT', settings));

export const joinStaff = (code: string, token: string) =>
  call<{ role: string }>(`${base(code)}/staff`, json('POST', { token }));

export const rotateStaffToken = (code: string) => call<Manage>(`${base(code)}/staff`, json('POST', { rotate: true }));

export const deleteTournament = (code: string) => call<null>(base(code), { method: 'DELETE' });

const DEVICE_KEY = 'cm-device';

/**
 * This browser's own ID, made once and kept: the server tells two reports
 * from one device apart from reports from two, and records which device
 * reports for a player. Denied persistence uses session storage or page memory,
 */
function deviceId(): string {
  const stored = readBrowserMemory(DEVICE_KEY, true);
  if (stored) {
    return stored;
  }
  const made = crypto.randomUUID();
  keepBrowserMemory(DEVICE_KEY, made, true);
  return made;
}

/** What the report endpoint says of the asker: the player's public key, the event, and whether this device reports for them. */
export interface PlayerAnswer {
  key: string | null;
  view: PublishedView;
  /** The token to keep, when this device just became the one that reports for the player. */
  reportToken?: string;
  reporter?: boolean;
  /** Whether the player is the signed-in account's at this event. */
  linked?: boolean;
}

export interface LookupCandidate {
  key: string;
  firstName: string;
  lastName: string;
}

export const lookupPlayer = (code: string, query: { lastName: string; firstName?: string }) =>
  call<{ candidates: LookupCandidate[]; view: PublishedView }>(
    `${base(code)}/report`,
    json('POST', { ...query, lookup: true })
  );

/** What a player's device sends as them: who they are, what it asks, and its token and ID. */
const asPlayer = (code: string, claim: PlayerClaim, body: object, reportToken?: string | null) =>
  call<PlayerAnswer>(`${base(code)}/report`, json('POST', { ...claim, ...body, reportToken, device: deviceId() }));

/**
 * A player says who they are; their public key, to follow their pairings with, and the event as it stands.
 * `expect` is the public key the page chose: the server refuses a claim that is anyone else's before it
 * claims a seat or links an account.
 */
export const identifyPlayer = (code: string, claim: PlayerClaim, reportToken?: string | null, expect?: string) =>
  asPlayer(code, claim, expect === undefined ? {} : { expect }, reportToken);

/**
 * A player reports the match their page shows, or takes their report back
 * ({ withdraw: true }), with the token of the device that reports for them.
 * `tap` is when they tapped, the same on every copy: a copy that arrives after a later tap's is refused.
 */
export const reportAsPlayer = (
  code: string,
  claim: PlayerClaim,
  report: ({ result: PlayerResult } | { withdraw: true }) & {
    /** What the page showed, and the event's `version`. */
    match: ShownMatch & { opponent: string; version: number };
    tap: number;
  },
  reportToken: string | null
) => asPlayer(code, claim, report, reportToken);

/** A player asks staff to drop them or come over, or cancels an open request, from the device that reports for them. */
export const askStaff = (
  code: string,
  claim: PlayerClaim,
  ask: { request: RequestKind; cancel?: true; id?: string },
  reportToken: string | null
) => asPlayer(code, claim, ask, reportToken);

/** Staff answer a player's request: confirm or decline a drop, or mark a contact done. */
export const answerRequest = (code: string, answer: { id: string; status: RequestAnswer }) =>
  call<Manage>(`${base(code)}/requests`, json('PUT', { ...answer, localTime: tomDateTime(new Date()) }));

/** The signed-in account stops being its player at the event: its Claim, or the row its POP ID made. */
export const leaveEvent = (code: string) => call<null>(`${base(code)}/claim`, { method: 'DELETE' });

/** Staff let another device report for a player, as when they change phones. */
export const releaseReporter = (code: string, playerId: string) =>
  call<null>(`${base(code)}/report?${new URLSearchParams({ player: playerId })}`, { method: 'DELETE' });

/** Everyone the invite link let onto the staff; the organizer's to see. */
export const fetchStaff = (code: string) => call<{ staff: StaffMember[] }>(`${base(code)}/staff`);

export const removeStaff = (code: string, userId: string) =>
  call<{ staff: StaffMember[] }>(`${base(code)}/staff?${new URLSearchParams({ user: userId })}`, {
    method: 'DELETE'
  });

/** The keys of the players whose pasted list can be read, once the event's lists are open. */
export const fetchListReaders = (code: string) => call<{ players: string[] }>(`${base(code)}/lists`);

/** One player's list, by the key the event's page knows them by, once the event's lists are open. */
export const fetchOpenList = (code: string, player: string) =>
  call<{ list: OpenList | null }>(`${base(code)}/lists?${new URLSearchParams({ player })}`);

/** Every list, for staff. */
export const fetchDecklists = (code: string) =>
  call<{ decklists: Decklist[]; mine: Decklist | null }>(`${base(code)}/decklists`);

/**
 * What a player's details find (see MyRegistration): with a token, the list
 * the device sent; with a sanctioned event's birth year, whose registration
 * the Player ID is. A wrong year counts against the Player ID.
 */
export const lookUpRegistration = (code: string, owner: ListOwner, proof: ListProof = {}) =>
  call<MyRegistration>(`${base(code)}/decklists?${listOwner(owner, proof)}`);

/** Registers or changes a registration; `was` renames an unsanctioned one from the names it had. */
export const submitRegistration = (
  code: string,
  registration: {
    profile: PlayerProfile;
    mode: DeckMode;
    deck: string;
    token: string | null;
    was?: Pick<PlayerProfile, 'firstName' | 'lastName'>;
    /** The birth year the registration had, when this save corrects it: what proves the Player ID. */
    wasYear?: string;
    /** Not the signed-in account's own registration, so the account's name stays its own. */
    someoneElse?: boolean;
  }
) =>
  call<{ decklist: Decklist; registration: Registration; token: string }>(
    `${base(code)}/decklists`,
    json('PUT', { ...registration, localTime: tomDateTime(new Date()) })
  );

/** Withdraws a registration: by its birth year at a sanctioned event, by the device's token at another. */
export const withdrawRegistration = (code: string, owner: ListOwner, proof: ListProof) =>
  call<null>(`${base(code)}/decklists?${listOwner(owner, proof)}`, { method: 'DELETE' });

/** Staff tick or clear one check for a player before round 1 (see shared/tournament/checkins.ts). */
export const saveCheckIn = (code: string, check: { playerId: string; mark: CheckMark; on: boolean }) =>
  call<Manage>(`${base(code)}/checkins`, json('PUT', check));

/** Every entry in the event's deck check record, with the staff a check may name as its checker. */
export interface DeckCheckRecord {
  entries: DeckCheckEntry[];
  checkers: StaffAccount[];
}

export const fetchDeckChecks = (code: string) => call<DeckCheckRecord>(`${base(code)}/deck-checks`);

/** Records a check, or with `replaces` an edit of one; answers with the whole record. */
export const recordDeckCheck = (
  code: string,
  check: Omit<DeckCheckInput, 'checker'> & ({ checkerId: string } | { checkerName: string })
) => call<DeckCheckRecord>(`${base(code)}/deck-checks`, json('POST', check));

export const removeDeckCheck = (code: string, id: string) =>
  call<DeckCheckRecord>(`${base(code)}/deck-checks?${new URLSearchParams({ id })}`, { method: 'DELETE' });

/** Every entry in the event's penalty note record, with the staff a note may name as its judge. */
export interface PenaltyNoteRecord {
  entries: PenaltyNoteEntry[];
  judges: StaffAccount[];
}

export const fetchPenaltyNotes = (code: string) => call<PenaltyNoteRecord>(`${base(code)}/penalty-notes`);

/** Records a note, or with `replaces` an edit of one; answers with the whole record. */
export const recordPenaltyNote = (
  code: string,
  note: Omit<PenaltyNoteInput, 'judge'> & ({ judgeId: string } | { judgeName: string })
) => call<PenaltyNoteRecord>(`${base(code)}/penalty-notes`, json('POST', note));

export const removePenaltyNote = (code: string, id: string) =>
  call<PenaltyNoteRecord>(`${base(code)}/penalty-notes?${new URLSearchParams({ id })}`, {
    method: 'DELETE'
  });

/** The event's result corrections, its head judge, and as what the viewer may approve one (null: they may not). */
export interface CorrectionRecord {
  corrections: CorrectionEntry[];
  headJudge: StaffAccount | null;
  approver: ApproverRole | null;
}

export const fetchCorrections = (code: string) => call<CorrectionRecord>(`${base(code)}/corrections`);

/** Corrects a result on the event as `version` was; answers with the event. */
export const correctResult = (code: string, request: CorrectionRequest) =>
  call<Manage>(`${base(code)}/corrections`, json('POST', { ...request, localTime: tomDateTime(new Date()) }));

/** The event's head judge, and the staff accounts that could be named. */
export interface HeadJudgeChoice {
  headJudge: StaffAccount | null;
  staff: StaffAccount[];
}

export const fetchHeadJudge = (code: string) => call<HeadJudgeChoice>(`${base(code)}/head-judge`);

/** The organizer names the head judge, or with null names none. */
export const nameHeadJudge = (code: string, userId: string | null) =>
  call<HeadJudgeChoice>(`${base(code)}/head-judge`, json('PUT', { userId }));

/** Staff unlock a list, so the player can send it again from another device. */
export const unlockDecklist = (code: string, owner: ListOwner) =>
  call<null>(`${base(code)}/decklists?${listOwner(owner)}`, { method: 'PATCH' });
