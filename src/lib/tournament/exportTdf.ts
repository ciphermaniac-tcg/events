/**
 * The .tdf for an event as the site has it: TOM's file with the results
 * entered here laid over it, or a Swiss event written out in TOM's layout.
 * An ended event's file is finalized once every match has its result; one
 * ended early is written as it stands, unfinalized. Players who gave no
 * Player ID or birth date get stand-ins TOM can read (tomReadable).
 */

import { hasPendingMatches, writeTdf } from '../../../shared/tournament/tdf';
import type { Tournament } from '../../../shared/tournament/types';
import { applyPending, type PendingResult } from '../../../shared/tournament/view';

export interface ExportSource {
  tournament: Tournament;
  pending: readonly PendingResult[];
  finished: boolean;
}

export function tdfText(source: ExportSource): string {
  const tournament = applyPending(source.tournament, source.pending);
  const xml = writeTdf(tournament, {
    finalized: (source.finished && !hasPendingMatches(tournament)) || undefined
  });
  return tomReadable(xml);
}

/**
 * The file as TOM can open it. TOM reads a Player ID as a 32-bit number, so
 * the leading 9 of the site's own ID for a player without one (isGeneratedId)
 * becomes a 1: still unique, and past any ID Play! Pokémon issues. It leaves
 * out a player with no birth date, so a blank one becomes 1899's, which TOM
 * places in Masters as the site does. It wants a number for the organizer's
 * Player ID, so a blank one becomes 0. Reading the file back undoes the first
 * two (src/pages/tournaments/tdfReader.ts).
 */
const tomReadable = (xml: string): string =>
  xml
    .replace(/\b(user)?id="9(\d{9})"/g, '$1id="1$2"')
    .replaceAll('<birthdate></birthdate>', '<birthdate>02/27/1899</birthdate>')
    .replace(' popid=""', ' popid="0"');

/** The file's name: the event's, and with `version`, which copy of the event it is. */
export function tdfFilename(tournament: Tournament, version?: number): string {
  const base =
    tournament.info.name
      .replace(/[^\w -]+/g, '')
      .replace(/\s+/g, ' ')
      .trim() || 'tournament';
  return version === undefined ? `${base}.tdf` : `${base} v${version}.tdf`;
}
