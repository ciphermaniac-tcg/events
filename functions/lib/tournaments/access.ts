/**
 * The checks every tournament route starts with: is the database bound, is
 * the code real, who is asking, and may they do this.
 */

import {
  decksEnabled,
  decksVisible,
  isSanctioned,
  type Manage,
  publicDecks,
  publicDivisions,
  publicPending,
  publicTournament,
  type PublishedView,
  type Role,
  type TournamentView,
  type Viewer
} from '../../../shared/tournament/view.js';
import { isAdmin } from '../../../shared/accounts/roles.js';
import { birthYear } from '../../../shared/tournament/divisions.js';
import { birthYearFits, fullNameKey } from '../../../shared/tournament/identify.js';
import { lookupPlayers } from '../../../shared/tournament/lookup.js';
import { savedOrder } from '../../../shared/tournament/tdf.js';
import type { Player, Tournament } from '../../../shared/tournament/types.js';
import { publicReports } from '../../../shared/tournament/reports.js';
import { publicRequests } from '../../../shared/tournament/requests.js';
import { jsonError, jsonResponse, noContent, PRIVATE } from '../api/responses.js';
import { type Context, param, sameOrigin } from '../auth/env.js';
import type { User } from '../auth/session.js';
import { both, either, firstRow, type Guard, rowsChanged } from '../d1.js';
import type { D1Like, D1Statement } from '../types.js';
import { type Asker, askerStands } from './roles.js';
import { stillAdmin } from '../auth/admin.js';
import { shownDecks } from './decks.js';
import { creditedWinner } from './winWrites.js';
import { isCode } from '../../../shared/tournament/eventCode.js';
import {
  type Change,
  mutate,
  type Mutation,
  NOT_STAFF,
  type Opened,
  type OpenOptions,
  openTournament,
  readAgain,
  SIGN_IN,
  type TournamentRow
} from './store.js';
import { msg } from '../../../shared/i18n.js';

/** A .tdf's worth of JSON with room to spare; a regional is well under a megabyte. */
export const MAX_TOURNAMENT_BYTES = 3 * 1024 * 1024;

export type Access = Opened & { db: D1Like };

/** The tournament and who is asking; a Response when either cannot be had. */
export async function open(context: Context<'code'>, options: OpenOptions = {}): Promise<Access | Response> {
  const db = context.env.TOURNAMENT_DB;
  if (!db) {
    return jsonError('Tournaments are not available', 503);
  }
  const code = codeOf(context);
  const opened = isCode(code) ? await openTournament(db, code, context.request, options) : null;
  return opened ? { db, ...opened } : jsonError('No such tournament', 404);
}

/** The event code a route names, as codes are stored. */
export const codeOf = (context: Context<'code'>): string => param(context.params.code).toUpperCase();

/**
 * What a poll names: the event, and the version the asker already holds
 * (`?since=`). Null when it names no version or no event, and the whole
 * answer is due.
 */
export function pollOf(context: Context<'code'>): { db: D1Like; code: string; since: number } | null {
  const since = Number(new URL(context.request.url).searchParams.get('since'));
  const db = context.env.TOURNAMENT_DB;
  const code = codeOf(context);
  return since && db && isCode(code) ? { db, code, since } : null;
}

/**
 * An event opened by one of its staff, with the hash of the session they
 * asked with. `watching` marks a site Admin off the event's staff reading it
 * as staff would: never what a change opens with (see openForStaff).
 */
export type StaffAccess = Access & { role: Role; hash: string; watching?: true };

/**
 * The access as staff's, or why the asker may not act as the event's staff.
 * With `watch`, a site Admin off its staff reads it as its staff do.
 */
function staffOnly(access: Access, watch: boolean): StaffAccess | Response {
  const { role, hash, user } = access;
  if (!user || !hash) {
    return jsonError(SIGN_IN, 401);
  }
  if (role) {
    return { ...access, role, hash };
  }
  return watch && isAdmin(user.role) ? { ...access, role: 'staff', hash, watching: true } : jsonError(NOT_STAFF, 403);
}

/**
 * Reads a staff route sends in the batch that opens the event, each held to
 * `guard`: the asker's standing as the route checks it, in SQL, so the reads
 * find nothing for anyone the route refuses. `session` is the one asking, and
 * the moment the batch reads it at.
 */
export type StaffReads = (
  db: D1Like,
  code: string,
  guard: Guard,
  session: { hash: string; now: number }
) => D1Statement[];

/**
 * Who a staff route lets in, as one SQL standing over the event's row (see
 * roles.ts), and what it tells anyone else signed in. A route whose reads go
 * along decides by this standing alone: it is read in the batch beside the
 * reads it holds, so who is let in and what the reads find cannot part ways.
 */
interface Rule {
  standing: (code: string, hash: string, now: number) => Guard;
  refusal: (access: Access) => Response;
}

/** `reads` held to the rule's standing, after the standing itself; nothing at all without a session. */
const heldTo = (reads: StaffReads, rule: Rule): OpenOptions => ({
  along: (db, code, session) => {
    if (!session) {
      return [];
    }
    const guard = rule.standing(code, session.hash, session.now);
    return [db.prepare(`SELECT ${guard.sql} AS admitted`).bind(...guard.values), ...reads(db, code, guard, session)];
  }
});

/** The access as the rule admits it, from the standing read first among its reads. */
function admitted(access: Access, rule: Rule): StaffAccess | Response {
  const [standing, ...along] = access.along;
  const { role, hash, user } = access;
  if (!user || !hash) {
    return jsonError(SIGN_IN, 401);
  }
  if (!firstRow<{ admitted: number }>(standing)?.admitted) {
    return rule.refusal(access);
  }
  return role ? { ...access, along, role, hash } : { ...access, along, role: 'staff', hash, watching: true };
}

/**
 * The event opened for a staff route: by `check` as before when it sends no
 * reads, by the rule's standing when it does. A batch that fails over the
 * reads does not answer a refused asker with the error: the standing is read
 * again alone, and only an asker it lets in hears the error.
 */
async function openChecked(
  context: Context<'code'>,
  reads: StaffReads | undefined,
  rule: Rule,
  check: (access: Access) => StaffAccess | Response
): Promise<StaffAccess | Response> {
  const decided = (access: Access | Response, decide: (access: Access) => StaffAccess | Response) =>
    access instanceof Response ? access : decide(access);
  if (!reads) {
    return decided(await open(context), check);
  }
  try {
    return decided(await open(context, heldTo(reads, rule)), access => admitted(access, rule));
  } catch (error) {
    const alone = decided(
      await open(
        context,
        heldTo(() => [], rule)
      ),
      access => admitted(access, rule)
    );
    if (alone instanceof Response) {
      return alone;
    }
    throw error;
  }
}

/** On the event's staff, as `staffOnly` asks of a staff change. */
const onItsStaff = (code: string, hash: string, now: number) => askerStands(code, { hash, role: 'staff' }, now);

/** The event is there: what the Admin arm of a read asks, since an Admin's standing names no event. */
const eventThere = (code: string): Guard => ({
  sql: 'EXISTS (SELECT 1 FROM tournaments WHERE code = ?)',
  values: [code]
});

const NOT_ITS_STAFF = () => jsonError(NOT_STAFF, 403);

/** As `open`, for what only staff, or a site Admin watching, may read; `reads` go along (see StaffReads). */
export function openForStaffRead(context: Context<'code'>, reads?: StaffReads): Promise<StaffAccess | Response> {
  const rule: Rule = {
    standing: (code, hash, now) => either(onItsStaff(code, hash, now), both(eventThere(code), stillAdmin(hash, now))),
    refusal: NOT_ITS_STAFF
  };
  return openChecked(context, reads, rule, access => staffOnly(access, true));
}

/** As `open`, for a change only staff may make: an Admin watching makes none. */
export async function openForStaff(context: Context<'code'>, reads?: StaffReads): Promise<StaffAccess | Response> {
  if (!sameOrigin(context.request)) {
    return jsonError('Forbidden', 403);
  }
  const rule: Rule = { standing: onItsStaff, refusal: NOT_ITS_STAFF };
  return openChecked(context, reads, rule, access => staffOnly(access, false));
}

/** As `openForStaff`, for what only the organizer may do; `refusal` tells anyone else so. */
export async function openForOwner(
  context: Context<'code'>,
  refusal = msg('Only the organizer can do that'),
  reads?: StaffReads
): Promise<StaffAccess | Response> {
  if (!sameOrigin(context.request)) {
    return jsonError('Forbidden', 403);
  }
  const rule: Rule = {
    standing: (code, hash, now) => askerStands(code, { hash, role: 'owner' }, now),
    refusal: access => (access.role ? jsonError(refusal, 403) : jsonError(NOT_STAFF, 403))
  };
  return openChecked(context, reads, rule, access => {
    const staff = staffOnly(access, false);
    return staff instanceof Response || staff.role === 'owner' ? staff : jsonError(refusal, 403);
  });
}

/** Who asks, as a staff change checks them again where it lands (see roles.ts). */
export const askerOf = (access: StaffAccess): Asker => ({ hash: access.hash, role: access.role });

/**
 * What a staff write that changed nothing answers: the event is gone, or the
 * asker may no longer write (only as organizer, with `ownerRefusal`, when only
 * the organizer may), or else what `otherwise` says.
 */
export async function answerMiss(
  access: StaffAccess,
  otherwise: () => Response | Promise<Response>,
  ownerRefusal?: string
): Promise<Response> {
  const again = await readAgain(access.db, access.row.code, askerOf(access));
  if ('error' in again) {
    return jsonError(again.error, again.status);
  }
  return ownerRefusal && again.asker?.role !== 'owner' ? jsonError(ownerRefusal, 403) : otherwise();
}

/**
 * Writes any of the event's staff may make beside the event, in one
 * transaction, each built on the guard that the asker is still on its staff
 * in whatever role: all of them land or none. Answers 204 when any landed,
 * or when the asker is still on staff and there was simply nothing to
 * change; otherwise why the asker may no longer write.
 */
export async function staffWrites(access: StaffAccess, writes: (guard: Guard) => D1Statement[]): Promise<Response> {
  const guard = askerStands(access.row.code, { hash: access.hash, role: 'staff' });
  const results = await access.db.batch(writes(guard));
  return results.some(result => rowsChanged(result) > 0) ? noContent() : answerMiss(access, noContent);
}

/**
 * Changes the event for its staff asker, trying again from a fresh read as
 * `mutate` does: each try lands only while the asker still holds the role
 * `change` is judged with, read again with the event after a miss.
 */
export const changeEvent = (access: StaffAccess, change: Change): Promise<Mutation> =>
  mutate(access.db, access.row, change, askerOf(access));

/**
 * What the views the browser reads carry of a single-elimination event's finish, by the IDs the view uses:
 * TOM's saved order (see savedOrder), and once decided, the winner the winners index credits (see
 * creditedWinner), so the page names the same one.
 */
function settled(row: TournamentRow, keys: Record<string, string>): Pick<Tournament, 'savedPlaces' | 'winner'> {
  const order = savedOrder(row.tournament);
  const winner = creditedWinner(row.tournament, row.pending);
  return {
    ...(order ? { savedPlaces: order.map(id => keys[id] ?? id) } : {}),
    ...(winner ? { winner: keys[winner] ?? winner } : {})
  };
}

// Each row's view, built once: a change both publishes it and answers with it.
const views = new WeakMap<TournamentRow, PublishedView>();

/** What anyone may read about the event: what is published to R2, and the base of every API view. */
export function publicViewOf(row: TournamentRow): PublishedView {
  const built = views.get(row) ?? buildView(row);
  views.set(row, built);
  return built;
}

function buildView(row: TournamentRow): PublishedView {
  return {
    code: row.code,
    mode: row.mode,
    version: row.version,
    updatedAt: row.updatedAt,
    tournament: { ...publicTournament(row.tournament, row.keys, !isSanctioned(row)), ...settled(row, row.keys) },
    pending: publicPending(row.pending, row.keys),
    reports: publicReports(row.reports, row.keys),
    requests: publicRequests(row.requests, row.keys),
    divisions: publicDivisions(row.tournament, row.keys, Date.now()),
    decks: decksVisible(row) ? publicDecks(shownDecks(row), row.keys) : {},
    settings: row.settings,
    store: row.storeId
  };
}

const NOT_PLAYING = { me: null, via: null } as const;

type Identity = Pick<Viewer, 'me' | 'via' | 'claim' | 'suggest'>;

/** The account's name as a player's would read, for matching one to the other; null without a last name. */
const accountName = (user: User) =>
  user.lastName ? { firstName: user.firstName ?? '', lastName: user.lastName } : null;

/** Whether the account's name is the player's, case and accents aside. */
function sameName(user: User, player: Pick<Player, 'firstName' | 'lastName'>): boolean {
  const name = accountName(user);
  return name !== null && fullNameKey(name) === fullNameKey(player);
}

/**
 * At a sanctioned event, the player whose POP ID the account holds. Its
 * POP ID, name and birth year all agreeing with the event's list, or the
 * account having proved it is them already (its reporter row, `claimed`),
 * the account is them. A POP ID is no proof on its own, as any account may
 * save one, so anything less is nobody until the player says who they are.
 */
function byPopId(row: TournamentRow, user: User | null, claimed: string | null): Identity {
  const popId = user?.popId ?? '';
  const player = row.tournament.players.find(candidate => candidate.id === popId);
  const key = player && row.keys[popId];
  if (!user || !key) {
    return NOT_PLAYING;
  }
  const year = birthYear(user.birthDate ?? '');
  const claim = { popId, ...(year === null ? {} : { birthYear: String(year) }) };
  const agrees = birthYearFits(player.birthDate, claim.birthYear) && sameName(user, player);
  return agrees || claimed === popId ? { me: key, via: 'pop', claim } : NOT_PLAYING;
}

/**
 * At an unsanctioned event, the one player whose name is near the account's
 * (see lookupPlayers), for the page to ask about. When it is the account's
 * name exactly, saying so claims them; a near miss only looks up their
 * table, since claiming takes the name as the event has it.
 */
function byName(row: TournamentRow, user: User | null): Identity {
  const name = user && accountName(user);
  const found = name?.firstName ? lookupPlayers(row.tournament.players, name) : [];
  const player = found.length === 1 ? found[0] : undefined;
  const key = player && row.keys[player.id];
  if (!name || !player || !key) {
    return NOT_PLAYING;
  }
  const exact = fullNameKey(name) === fullNameKey(player);
  return { ...NOT_PLAYING, suggest: { key, ...(exact ? { claim: name } : {}) } };
}

/**
 * Which player the viewer is, how the page knows, and what the player says
 * to report: at a sanctioned event the one whose POP ID the account holds,
 * at an unsanctioned one the one its Claim names, by their full name. There
 * an account that is no player yet may be offered the one it looks to be.
 */
function identityOf(access: Access): Identity {
  const { row, user, claimed } = access;
  if (isSanctioned(row)) {
    return byPopId(row, user, claimed);
  }
  const player = row.tournament.players.find(candidate => candidate.id === claimed);
  const key = player && row.keys[player.id];
  return key
    ? { me: key, via: 'claim', claim: { lastName: player.lastName, firstName: player.firstName } }
    : byName(row, user);
}

/** What the event's public page reads from the API, shaped for the viewer: staff see decks before the public does. */
export function viewOf(access: Access): TournamentView {
  const { row, user, role } = access;
  const decks = role && decksEnabled(row.settings) ? publicDecks(shownDecks(row), row.keys) : undefined;
  return {
    ...publicViewOf(row),
    ...(decks ? { decks } : {}),
    viewer: { role, ...identityOf(access), signedIn: user !== null }
  };
}

/** Staff get the whole document, pending results and invite token included. */
export function manageView(access: Pick<StaffAccess, 'row' | 'role' | 'watching'>): Manage {
  const { row, role, watching } = access;
  return {
    lastImportAt: row.lastImportAt ?? null,
    code: row.code,
    mode: row.mode,
    version: row.version,
    updatedAt: row.updatedAt,
    tournament: { ...row.tournament, ...settled(row, {}) },
    pending: row.pending,
    reports: row.reports,
    requests: row.requests,
    settings: row.settings,
    decks: shownDecks(row),
    checkins: row.checkins,
    pairedThrough: row.pairedThrough ?? {},
    role,
    staffToken: role === 'owner' ? row.staffToken : null,
    store: row.storeId,
    ...(watching ? { watching } : {})
  };
}

/** Event data is shared by link, not for search engines to list. */
export function privateJson(body: unknown, status = 200): Response {
  return jsonResponse(body, { ...PRIVATE, status, headers: { 'X-Robots-Tag': 'noindex' } });
}
