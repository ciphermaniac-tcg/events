/**
 * POST /api/tournaments/:code/report — lookup:true returns surname candidates without claiming a seat.
 * Reporting identity still takes exact normalized names, or a Player ID and birth year at sanctioned events.
 * Current identity claims are unverified: a filed result needs staff acceptance, unless both players report
 * the same result from two devices at a Swiss event that lets agreeing reports settle (agreedOutcome).
 * { expect } names the public key the page chose: a claim that resolves to anyone else is refused before
 * any seat or account write, so a fuzzy lookup's pick cannot become another player's seat.
 * Sent again, a report that stands or already counted answers as it did and changes nothing.
 * With { withdraw: true }, the reporting device takes back its report before it locks (withdrawReport).
 * With { request: 'drop' }, the reporting device asks staff to drop the player (requests.ts).
 * A claim another device holds is refused, so one device is the player at a time.
 * GET returns retained filing evidence to staff; DELETE releases a reporting seat.
 */

import { mayBeUnder13, UNDER_13 } from '../../../../shared/accounts/age.js';
import { birthYear } from '../../../../shared/tournament/divisions.js';
import { lookupPlayers } from '../../../../shared/tournament/lookup.js';
import { findPlayer, type PlayerClaim } from '../../../../shared/tournament/identify.js';
import {
  agreedOutcome,
  fileReport,
  isLocked,
  PLAYER_RESULTS,
  type PlayerReport,
  playerReport,
  type PlayerResult,
  reportableMatch,
  reportedOutcome,
  type ShownMatch,
  stillShown,
  withdrawReport
} from '../../../../shared/tournament/reports.js';
import { isRequestKind, TOO_SOON } from '../../../../shared/tournament/requests.js';
import type { Match, PodCategory } from '../../../../shared/tournament/types.js';
import { applyPending, isSanctioned, type TournamentSettings } from '../../../../shared/tournament/view.js';
import { readJsonObject } from '../../../lib/api/body.js';
import { createRateLimiter, rateLimitAddress } from '../../../lib/api/rateLimiter.js';
import { jsonError } from '../../../lib/api/responses.js';
import { type Context, sameOrigin } from '../../../lib/auth/env.js';
import { firstRow } from '../../../lib/d1.js';
import {
  type Access,
  open,
  openForStaff,
  privateJson,
  publicViewOf,
  staffWrites
} from '../../../lib/tournaments/access.js';
import { publishAfter } from '../../../lib/tournaments/publish.js';
import { commandChanges } from '../../../lib/tournaments/results.js';
import { podOf, sameMatch } from '../../../../shared/tournament/rounds.js';
import {
  type Asker,
  type Claim,
  claimReporter,
  deviceOf,
  type Elsewhere,
  readAlong,
  releaseReporter,
  seatHeld,
  type SeatRead
} from '../../../lib/tournaments/reporters.js';
import {
  type Filed,
  type FiledSince,
  filedSince,
  filedSinceQuery,
  reportEvidence,
  reportEvidenceQuery,
  type Tap
} from '../../../lib/tournaments/reportHistory.js';
import { playerRequestChanges } from '../../../lib/tournaments/requests.js';
import { admission, admitTry, clearFailures, LOCKED_OUT } from '../../../lib/tournaments/attempts.js';
import {
  type Changes,
  type Held,
  mutateHeld,
  type Refused,
  type TournamentRow
} from '../../../lib/tournaments/store.js';
import type { D1Statement } from '../../../lib/types.js';
import { msg } from '../../../../shared/i18n.js';

type Body = Record<string, unknown>;

const text = (value: unknown) => (typeof value === 'string' ? value.slice(0, 60) : undefined);

function claimOf(body: Body): PlayerClaim {
  return {
    popId: text(body.popId),
    birthYear: text(body.birthYear),
    lastName: text(body.lastName),
    firstName: text(body.firstName)
  };
}

const NOT_REPORTER = msg('Someone else is already reporting for this player. Ask staff if that’s wrong.');

/**
 * What the player's page showed them: the match, and the event's version. A
 * page from before it named the opponent or the version leaves them out.
 */
type Shown = ShownMatch & { opponent?: string | undefined; version?: number | undefined };

const count = (value: unknown) => (typeof value === 'number' ? value : undefined);

function shownOf(value: unknown): Shown | undefined {
  const shown = typeof value === 'object' && value ? (value as Record<string, unknown>) : {};
  const { pod, round, table } = shown;
  return typeof pod === 'string' && typeof round === 'number' && typeof table === 'number'
    ? {
        pod: pod as PodCategory,
        round,
        table,
        opponent: text(shown.opponent),
        version: count(shown.version)
      }
    : undefined;
}

interface Filing {
  claim: PlayerClaim;
  /** Null takes back the player's report (see withdrawReport). */
  result: PlayerResult | null;
  shown: Shown | undefined;
  /** The tap that sent this, which a copy sent again shares; none from a page that does not say. */
  tap?: Tap;
  /** What was filed for them since the version their page showed, read with the event. */
  since: FiledSince;
  device: string;
  account: string | null;
  claimedAt: number;
}

/** Whether the page showed player `id` against this opponent: a round repaired since can seat another at the same table. */
function sameOpponent(row: TournamentRow, { p1, p2 }: Pick<Match, 'p1' | 'p2'>, id: string, shown: Shown | undefined) {
  const opponent = p1 === id ? p2 : p1;
  return shown?.opponent === undefined || (opponent !== null && row.keys[opponent] === shown.opponent);
}

/** The player's open match, as their page showed it, or why they cannot report it. */
function filedMatch(row: TournamentRow, filing: Filing) {
  const found = findPlayer(row.tournament, isSanctioned(row), filing.claim);
  if (!found.ok) {
    return found.error;
  }
  const open = reportableMatch(applyPending(row.tournament, row.pending), found.id);
  if (typeof open === 'string') {
    return open;
  }
  return stillShown(open, filing.shown) && sameOpponent(row, open.match, found.id, filing.shown)
    ? { open, id: found.id }
    : msg('Your pairing has changed; check your table');
}

/** The player's report of their open match, or why they cannot report. */
function readReport(row: TournamentRow, filing: Filing, result: PlayerResult) {
  const filed = filedMatch(row, filing);
  return typeof filed === 'string'
    ? filed
    : playerReport(filed.open, filed.id, result, { at: Date.now(), device: filing.device });
}

/**
 * Whether the match the page showed already has the result this report says:
 * one that counted, sent again because its answer was lost. Only a page that
 * names the opponent is told so.
 */
function settledAsSaid(row: TournamentRow, { claim, result, shown }: Filing): boolean {
  const found = findPlayer(row.tournament, isSanctioned(row), claim);
  if (!found.ok || !result || !shown?.opponent) {
    return false;
  }
  const { id } = found;
  const match = podOf(applyPending(row.tournament, row.pending), id)
    ?.rounds.find(round => round.number === shown.round)
    ?.matches.find(({ table, p1, p2 }) => table === shown.table && (p1 === id || p2 === id));
  return Boolean(match && sameOpponent(row, match, id, shown) && match.outcome === reportedOutcome(match, id, result));
}

/**
 * Whether the tap is the player's last word: later than all this device sent
 * that has landed, seen on its page or not, with nothing filed from another
 * device since what the page showed. If it is not, it is a copy that came
 * late, or its page is behind. One from a page that names no tap always is.
 */
const lastWord = ({ tap, since }: Filing): boolean => !tap || (!since.elsewhere && tap.at > since.latest);

/**
 * Whether this very report stands already, from this device: again, it keeps
 * its time and leaves no second record. Tapped anew it is filed anew, while
 * it can change: what was sent between the two taps may still arrive.
 */
function standsAlready(reports: readonly PlayerReport[], report: PlayerReport, filing: Filing): boolean {
  const { by, device, outcome, at } = report;
  const own = reports.find(other => other.by === by && sameMatch(other, report));
  return own?.device === device && own?.outcome === outcome && (!filing.tap || !lastWord(filing) || isLocked(own, at));
}

/** What a tap leaves in the event's report history, which tells any copy of an earlier one that it is late. */
const record = (filing: Filing, report: Filed) => ({
  reportEvidence: {
    report: { ...report, ...(filing.tap ? { tap: filing.tap } : {}) },
    account: filing.account,
    claimedAt: filing.claimedAt
  }
});

/** A 409, so the page reads the event again: one too far behind to report from catches up. */
const MOVED_ON = { error: msg('That match has changed. Look again.'), status: 409 };

/** The player's report taken back, while it can still change. */
function withdrawnChanges(row: TournamentRow, filing: Filing): Changes | string | Refused {
  const filed = filedMatch(row, filing);
  if (typeof filed === 'string') {
    return filed;
  }
  const { pod, round, match } = filed.open;
  const key = { pod: pod.category, round: round.number, table: match.table, p1: match.p1, p2: match.p2 };
  const own = row.reports.find(report => report.by === filed.id && sameMatch(report, key));
  const last = lastWord(filing);
  const taken =
    filing.tap && last ? record({ ...filing, account: null }, { ...key, by: filed.id, at: Date.now() }) : {};
  // None stands: nothing to take back, only the word that nothing sent before may stand.
  if (!own) {
    return taken;
  }
  if (!last) {
    return MOVED_ON;
  }
  const reports = withdrawReport(row.reports, own, Date.now());
  return typeof reports === 'string' ? reports : { reports, ...taken };
}

/** Why players cannot report here, or null when they can. */
function closedToReports(settings: TournamentSettings): string | null {
  if (!settings.playerReporting) {
    return msg('Results at this event are reported to staff');
  }
  return settings.finished ? msg('This event is over') : null;
}

/**
 * The result two agreeing reports enter, as staff entering it would, where
 * the event lets them settle a match; nothing where it does not, or where the
 * entry is refused (a locked round), so the reports wait for staff as before.
 */
function agreedResult(row: TournamentRow, report: PlayerReport, reports: readonly PlayerReport[]): Changes {
  if (row.mode !== 'swiss' || !row.settings.agreedReportsSettle) {
    return {};
  }
  const { pod, round, table, p1, p2 } = report;
  const outcome = agreedOutcome(reports.filter(other => sameMatch(other, report)));
  if (!outcome) {
    return {};
  }
  const entered = commandChanges(
    row,
    { type: 'reportResult', pod, round, table, p1, p2, outcome, expected: 'pending' },
    null
  );
  return typeof entered === 'string' || entered.refusal ? {} : { tournament: entered.tournament };
}

/** A report, rechecked against the event on each mutation attempt: waiting for staff, or settling an agreed match. */
function reportChanges(row: TournamentRow, filing: Filing): Changes | string | Refused {
  const closed = closedToReports(row.settings);
  if (closed) {
    return closed;
  }
  if (filing.result === null) {
    return withdrawnChanges(row, filing);
  }
  const report = readReport(row, filing, filing.result);
  if (typeof report === 'string' ? settledAsSaid(row, filing) : standsAlready(row.reports, report, filing)) {
    return {};
  }
  if (typeof report === 'string') {
    return report;
  }
  if (!lastWord(filing)) {
    return MOVED_ON;
  }
  const reports = fileReport(row.reports, report);
  return typeof reports === 'string'
    ? reports
    : {
        reports,
        ...record(filing, report),
        ...agreedResult(row, report, reports)
      };
}

/**
 * A room of players shares the venue's address, and each says who they are,
 * reports and asks again a few times a round, most of it in the minutes a
 * round ends; this stops a script, not a busy event. It matches the event
 * page's own limit.
 */
const rateLimiter = createRateLimiter({ windowMs: 10 * 60 * 1000, maxRequests: 1200 });

/**
 * The event and what the request asks, when it may ask of it; the refusal
 * when it may not. The seat the body's Player ID names is read with the
 * event, so a returning reporter waits on the database once before writing.
 */
async function reachable(context: Context<'code'>): Promise<{ access: Access; body: Body } | Response> {
  if (!sameOrigin(context.request)) {
    return jsonError('Forbidden', 403);
  }
  if (!rateLimiter.allows(rateLimitAddress(context.request))) {
    return jsonError('Too many reports from here. Try again shortly.', 429);
  }
  const body: Body = (await readJsonObject(context.request, 1024)) ?? {};
  const popId = claimOf(body).popId?.trim();
  const version = shownOf(body.match)?.version;
  // What was filed since the page's version goes last (see report).
  const access = await open(context, {
    along: (db, code) => [
      ...(popId ? [readAlong(db, code, popId)] : []),
      ...(version === undefined ? [] : [filedSinceQuery(db, code, version)])
    ]
  });
  return access instanceof Response ? access : { access, body };
}

/** The player a claim names, with the admission of its try when that waits for the seat's read (see checkedClaim). */
interface Found {
  id: string;
  admit?: D1Statement;
  read?: SeatRead | null;
}

/** Who the request asks as: its device's token and ID, and who is signed in (see accountFor). */
const askerOf = (access: Access, body: Body, found: Found): Asker => ({
  held: body.reportToken,
  device: body.device,
  user: access.user,
  ...(found.admit ? { admit: found.admit } : {}),
  ...(found.read ? { read: found.read } : {})
});

/**
 * The asker's standing as player `id`'s reporter, or the answer that refuses them: linked elsewhere, no
 * standing to be had, or another device reporting (`taken`, with its status).
 */
async function standingIn(
  access: Access,
  body: Body,
  found: Found,
  taken: [string, number]
): Promise<Claim | Response> {
  const standing = await claimReporter(access.db, access.row, found.id, askerOf(access, body, found));
  if ('elsewhere' in standing) {
    return linkedElsewhere(access.row, standing);
  }
  if ('error' in standing) {
    return jsonError(standing.error, standing.status);
  }
  return standing.reporter ? standing : jsonError(...taken);
}

/** The refusal for an account that is already another player here, naming that player by their public key. */
const linkedElsewhere = (row: TournamentRow, standing: Elsewhere) =>
  privateJson(
    { error: msg('You’re linked to another player here'), linkedKey: row.keys[standing.elsewhere] ?? null },
    409
  );

/**
 * What the asker's change holds to as it lands: the seat they reported from
 * still theirs. One released, or released and claimed again, since they were
 * found to hold it turns the change away, retries included.
 */
const heldBy = (access: Access, id: string, claim: Claim): Held => ({
  standing: seatHeld(access.row, id, claim, access.hash),
  refusal: { error: NOT_REPORTER, status: 403 }
});

/**
 * What the answer says of the asker: the token when its device just claimed
 * the player, whether it reports, and whether the player is its account's.
 */
const standingOf = (claim: Claim) => ({
  reporter: claim.reporter,
  linked: claim.linked,
  ...(claim.token ? { reportToken: claim.token } : {})
});

/** The answer to a player's ask: their public key, the event's public view, and their standing. */
const answer = (row: TournamentRow, id: string, claim: Claim) =>
  privateJson({ key: row.keys[id] ?? null, view: publicViewOf(row), ...standingOf(claim) });

type Read = Parameters<typeof filedSince>[0];

interface Again {
  again?: { read: D1Statement; since: (read: Read) => FiledSince };
}

/**
 * The tap a page says sent the body, what was filed for player `id` since the
 * version that page showed, and how to read that `again`.
 */
async function tapIn(access: Access, body: Body, id: string): Promise<Pick<Filing, 'tap' | 'since'> & Again> {
  const { tap, device } = body;
  const version = shownOf(body.match)?.version;
  if (typeof tap !== 'number' || typeof device !== 'string' || version === undefined) {
    return { since: { latest: 0, elsewhere: false } };
  }
  const from = await deviceOf(device);
  const since = (read: Read) => filedSince(read, id, from);
  const again = { read: filedSinceQuery(access.db, access.row.code, version), since };
  return { tap: { at: tap, from }, since: since(access.along.at(-1)), again };
}

/** Files the report, from the device that reports for the player, and publishes what it changed. */
async function report(context: Context<'code'>, access: Access, body: Body, who: Found & { claim: PlayerClaim }) {
  // { withdraw: true } takes the report back, as pressing its answer again does.
  const result = body.withdraw === true ? null : (body.result as PlayerResult);
  if (result !== null && !PLAYER_RESULTS.includes(result)) {
    return jsonError('Not a result', 400);
  }
  const { db, row } = access;
  const standing = await standingIn(access, body, who, [NOT_REPORTER, 403]);
  if (standing instanceof Response) {
    return standing;
  }
  const { again, ...tapped } = await tapIn(access, body, who.id);
  const filing = {
    claim: who.claim,
    result,
    shown: shownOf(body.match),
    ...tapped,
    device: standing.device ?? '',
    account: standing.account,
    claimedAt: standing.claimedAt
  };
  const held = heldBy(access, who.id, standing);
  if (again) {
    // Held up between its read and its write, a copy may have been overtaken by the player's next tap.
    held.along = {
      read: again.read,
      take: read => {
        filing.since = again.since(read);
      }
    };
  }
  const outcome = await mutateHeld(db, row, r => reportChanges(r, filing), held);
  if ('error' in outcome) {
    return jsonError(outcome.error, outcome.status);
  }
  await publishAfter(context, outcome.row);
  return answer(outcome.row, who.id, standing);
}

/**
 * The player asks staff to drop them ({ request: 'drop' }) or
 * cancels an open request ({ cancel: true }), from the device that
 * reports for them, so nobody else can ask on their behalf. A cancel names
 * the request the page showed by its `id`; one from an older page does not.
 */
async function ask(context: Context<'code'>, access: Access, body: Body, found: Found) {
  const kind = body.request;
  if (!isRequestKind(kind)) {
    return jsonError('Not a request', 400);
  }
  const { id } = found;
  const standing = await standingIn(access, body, found, [NOT_REPORTER, 403]);
  if (standing instanceof Response) {
    return standing;
  }
  const cancel = body.cancel === true && { made: text(body.id) };
  const request = { id: crypto.randomUUID(), player: id, kind, cancel, at: Date.now() };
  const outcome = await mutateHeld(
    access.db,
    access.row,
    row => playerRequestChanges(row, request),
    heldBy(access, id, standing)
  );
  if ('error' in outcome) {
    return jsonError(outcome.error, outcome.error === TOO_SOON ? 429 : outcome.status);
  }
  // Asking again for what already stands writes nothing, so there is nothing new to publish.
  if (outcome.row.version !== access.row.version) {
    await publishAfter(context, outcome.row);
  }
  return answer(outcome.row, id, standing);
}

const CLAIMED = msg('Another device already claimed this player. Ask staff if that’s wrong.');

/**
 * Exact reporting identity and seat ownership, independent of fuzzy table
 * lookup. One device is the player at a time: another that says it is them
 * is refused, short of being the account the player is, until staff release
 * the player. It can still look up their table.
 */
async function identify(access: Access, body: Body, found: Found) {
  const standing = await standingIn(access, body, found, [CLAIMED, 409]);
  return standing instanceof Response ? standing : answer(access.row, found.id, standing);
}

/** Staff let another device claim a player ({ player }, their Player ID or the event's own ID for them). */
export async function onRequestDelete(context: Context<'code'>): Promise<Response> {
  const access = await openForStaff(context);
  if (access instanceof Response) {
    return access;
  }
  const player = new URL(context.request.url).searchParams.get('player') ?? '';
  if (!access.row.tournament.players.some(p => p.id === player)) {
    return jsonError('No such player', 404);
  }
  const { db, row } = access;
  return staffWrites(access, guard => [
    releaseReporter(db, row.code, player, guard),
    // Staff vouch for the player, so their Player ID's wrong birth years are forgiven too.
    clearFailures(db, row.code, player, guard)
  ]);
}

/** At a sanctioned event, the Player ID asked about when it is on the event's list: the one a wrong year counts against. */
function listedPopId(row: TournamentRow, claim: PlayerClaim): string | null {
  const popId = claim.popId?.trim() ?? '';
  return isSanctioned(row) && row.tournament.players.some(player => player.id === popId) ? popId : null;
}

const NOT_EXPECTED = msg('That isn’t the player this page chose');

/**
 * The player the claim names, or the refusal: no such player, or a Player ID
 * refused for too many wrong birth years (see lib/tournaments/attempts.ts),
 * which a wrong year here counts toward.
 */
async function checkedClaim(access: Access, claim: PlayerClaim, expect: unknown): Promise<Found | Response> {
  const { db, row } = access;
  const found = findPlayer(row.tournament, isSanctioned(row), claim);
  if (found.ok && under13(row, found.id)) {
    return jsonError(UNDER_13, 403);
  }
  // Judged first, then let in or refused by one statement, so tries landing at once are taken one at a time.
  const popId = listedPopId(row, claim);
  const chosen = found.ok && (expect === undefined || row.keys[found.id] === expect);
  const attempt = popId && { db, code: row.code, popId, right: found.ok, now: Date.now() };
  // A try that goes on to the seat is let in with the seat's first read (see claimReporter): one wait, not two.
  if (chosen && attempt) {
    return { id: found.id, admit: admission(attempt), read: firstRow<SeatRead>(access.along[0]) };
  }
  if (attempt && !(await admitTry(attempt))) {
    return jsonError(LOCKED_OUT, 429);
  }
  if (!found.ok) {
    return privateJson({ error: found.error, ambiguous: found.ambiguous === true }, 404);
  }
  return chosen ? found : jsonError(NOT_EXPECTED, 404);
}

/** Whether the event's list says the player may be under 13, who hands the site nothing (shared/accounts/age.ts). */
function under13(row: TournamentRow, id: string): boolean {
  const player = row.tournament.players.find(candidate => candidate.id === id);
  return isSanctioned(row) && mayBeUnder13(birthYear(player?.birthDate ?? ''), new Date());
}

export async function onRequestPost(context: Context<'code'>): Promise<Response> {
  const asked = await reachable(context);
  if (asked instanceof Response) {
    return asked;
  }
  const { access, body } = asked;
  const files = body.result !== undefined || body.withdraw === true;
  const refusal = files ? closedToReports(access.row.settings) : null;
  if (refusal) {
    return jsonError(refusal, 403);
  }
  if (body.lookup === true) {
    return lookup(access, body);
  }
  const claim = claimOf(body);
  const found = await checkedClaim(access, claim, body.expect);
  if (found instanceof Response) {
    return found;
  }
  if (body.request !== undefined) {
    return ask(context, access, body, found);
  }
  return files ? report(context, access, body, { ...found, claim }) : identify(access, body, found);
}

/** Staff retain the original claims and filed reports for later review, even after a result is accepted. */
export async function onRequestGet(context: Context<'code'>): Promise<Response> {
  const access = await openForStaff(context, (db, code, guard) => [reportEvidenceQuery(db, code, guard)]);
  return access instanceof Response ? access : privateJson({ history: reportEvidence(access.along[0]) });
}

/** Read-only table lookup: no seat, token, account link, or identity-attempt side effects. */
function lookup(access: Access, body: Body): Response {
  if (body.result !== undefined) {
    return jsonError('Confirm your reporting identity first', 400);
  }
  const { row } = access;
  const view = publicViewOf(row);
  // Names as the event publishes them: a near miss must not reveal a surname the public page shortens.
  const published = new Map(view.tournament.players.map(player => [player.id, player]));
  const candidates = lookupPlayers(row.tournament.players, {
    lastName: text(body.lastName) ?? '',
    firstName: text(body.firstName)
  }).map(player => {
    const key = row.keys[player.id] ?? '';
    const shown = published.get(key);
    return { key, firstName: shown?.firstName ?? '', lastName: shown?.lastName ?? '' };
  });
  return privateJson({ candidates, view });
}
