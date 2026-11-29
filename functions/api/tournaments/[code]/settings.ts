/**
 * PUT /api/tournaments/:code/settings — staff change the event's settings
 * (see TournamentSettings). Showing decks sooner than the event does now, or
 * opening its lists to everyone, is the organizer's call alone: a staff
 * member could otherwise reveal every player's deck mid-event and hide them
 * again. Only the event of a store with a league becomes sanctioned, and a
 * store's event, once sanctioned, stays so. A Community organizer's event
 * moved to another date takes that date only while they hold no other event
 * on it.
 */

import {
  readSettings,
  type Role,
  sanctionedSettingsError,
  showsDecksSooner,
  type TournamentSettings,
  unsanctionedPlayer
} from '../../../../shared/tournament/view.js';
import { playerName } from '../../../../shared/tournament/types.js';
import { applyLifecycleOperation } from '../../../../shared/tournament/lifecycle.js';
import { lifecycleDocument } from '../../../../shared/tournament/lifecycleImport.js';
import { commandContext } from '../../../lib/tournaments/commandContext.js';
import type { D1Like } from '../../../lib/types.js';
import { readJsonBody } from '../../../lib/api/body.js';
import type { Context } from '../../../lib/auth/env.js';
import { staffChange } from '../../../lib/tournaments/answers.js';
import { type Change, changesNothing, dayChange, type TournamentRow } from '../../../lib/tournaments/store.js';
import { msg, msgf } from '../../../../shared/i18n.js';

const SOONER = msg('Only the organizer can show decks sooner');
const OPENS = msg('Only the organizer can open the lists');

/** Why the settings reveal more than the row does, which only the organizer may; null when they don't, or the asker is the organizer. */
function revealRefusal(role: Role | null, row: TournamentRow, next: TournamentSettings): string | null {
  if (role === 'owner') {
    return null;
  }
  if (showsDecksSooner(next.deckVisibility, row.settings.deckVisibility)) {
    return SOONER;
  }
  // Open decklists are shown to everyone once round 1 is paired, so opening them is the organizer's call.
  return next.decklists === 'open' && row.settings.decklists !== 'open' ? OPENS : null;
}

/**
 * Whether the row's event may become sanctioned: it is a store's, and the
 * store has its league. Asked of the database only when `change` turns it on.
 */
async function maySanction(db: D1Like, row: TournamentRow, change: unknown): Promise<boolean> {
  const turnsOn = !row.settings.sanctioned && readSettings(change, row.settings)?.sanctioned;
  if (row.storeId === null || !turnsOn) {
    return row.storeId !== null;
  }
  const store = await db.prepare('SELECT league_id FROM stores WHERE id = ?').bind(row.storeId).first<{
    league_id: string | null;
  }>();
  return Boolean(store?.league_id);
}

/** Why `next` cannot change whether the row's event is sanctioned; null when it can, or leaves it as it is. */
function sanctioningRefusal(row: TournamentRow, next: TournamentSettings, sanctionable: boolean): string | null {
  if (next.sanctioned === row.settings.sanctioned) {
    return null;
  }
  if (!next.sanctioned) {
    return row.storeId === null ? null : msg('A store runs sanctioned events only');
  }
  // Once play starts, players can't be asked for what a sanctioned event seats them by.
  const unseated = unsanctionedPlayer(row.tournament);
  if (unseated) {
    return msgf(
      'Once round 1 is paired, an event is sanctioned only when every player has a Player ID and birth year. {name} is missing one.',
      { name: playerName(unseated) }
    );
  }
  if (sanctionable) {
    return null;
  }
  return row.storeId === null
    ? msg('Only a store runs sanctioned events')
    : msg('An unsanctioned store runs unsanctioned events only');
}

/** The settings `change` makes of the row's, or why it cannot make them. */
function changedSettings(change: unknown, row: TournamentRow, sanctionable: boolean): TournamentSettings | string {
  const next = readSettings(change, row.settings);
  if (!next) {
    return msg('Not a settings change');
  }
  const refused = sanctioningRefusal(row, next, sanctionable);
  if (refused) {
    return refused;
  }
  const invalid =
    row.mode === 'swiss' ? sanctionedSettingsError(change as object, row.settings, next, row.tournament.info) : null;
  return invalid ?? { ...next, idle: false };
}

/** An early Prerelease conclusion acknowledges standings at stage 8 (SPEC 3.6). */
function concludedPrerelease(row: TournamentRow, settings: TournamentSettings) {
  const tournament = lifecycleDocument(row.tournament);
  if (
    row.mode !== 'swiss' ||
    settings.finished === row.settings.finished ||
    tournament.settings?.mode !== 'PRERELEASE'
  ) {
    return {};
  }
  if (!settings.finished) {
    return {
      tournament: {
        ...tournament,
        settings: { ...tournament.settings, stage: 4 as const },
        pods: tournament.pods.map(({ prereleaseConcluded: _ended, ...pod }) => pod)
      }
    };
  }
  const ctx = commandContext(tournament, undefined, settings.sanctioned);
  const finished = applyLifecycleOperation(tournament, { type: 'finish' }, ctx);
  return finished.ok ? { tournament: finished.tournament } : finished.error!;
}

/** The change `change` makes of the event's settings, as the asker's role allows. */
function settingsChange(change: unknown, sanctionable: boolean): Change {
  return (row, role): ReturnType<Change> => {
    const settings = changedSettings(change, row, sanctionable);
    if (typeof settings === 'string') {
      return settings;
    }
    const refusal = revealRefusal(role, row, settings);
    if (refusal) {
      return { error: refusal, status: 403 };
    }
    if (changesNothing(row, row.settings, settings)) {
      return {};
    }
    const conclusion = concludedPrerelease(row, settings);
    return typeof conclusion === 'string' ? conclusion : { settings, ...dayChange(row, settings), ...conclusion };
  };
}

export function onRequestPut(context: Context<'code'>): Promise<Response> {
  return staffChange(context, async access => {
    const body = await readJsonBody(context.request, 4096);
    const change = body.ok ? body.value : null;
    const sanctionable = await maySanction(access.db, access.row, change);
    // Judged against the event as each try finds it: decks the organizer hid meanwhile are not staff's to show again.
    return settingsChange(change, sanctionable);
  });
}
