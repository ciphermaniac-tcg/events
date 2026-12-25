/**
 * POST /api/tournaments/:code/commands — one organizer action (see
 * shared/tournament/commands.ts), or a list of results, from the event's staff.
 *
 * A Swiss event applies it to the document. A TOM-run event takes only the
 * round clock, which the site runs; its results are entered in TOM (see
 * functions/lib/tournaments/results.ts).
 */

import type { Command } from '../../../../shared/tournament/commands.js';
import { readCommand } from '../../../../shared/tournament/readCommand.js';
import { readJsonObject } from '../../../lib/api/body.js';
import { jsonError } from '../../../lib/api/responses.js';
import type { Context } from '../../../lib/auth/env.js';
import { staffChange } from '../../../lib/tournaments/answers.js';
import { commandChanges, resultsChanges } from '../../../lib/tournaments/results.js';
import type { TournamentRow } from '../../../lib/tournaments/store.js';

/**
 * The command as this event takes it: a Community organizer's event is of no
 * Cup or Challenge, and holds the date its start time names. Local and
 * Prerelease choices are retained.
 */
function forEvent(command: Command, row: TournamentRow): Command {
  if (command.type !== 'updateInfo' || row.communityDay === null) {
    return command;
  }
  const { startDate: _date, eventType, ...rest } = command.info;
  const info = eventType === 'local' || eventType === 'prerelease' ? { ...rest, eventType } : rest;
  return { ...command, info };
}

/** The most a request may hold: results for about a thousand tables. */
const MAX_BYTES = 128 * 1024;

export function onRequestPost(context: Context<'code'>): Promise<Response> {
  return staffChange(context, async access => {
    const value = await readJsonObject(context.request, MAX_BYTES);
    if (Array.isArray(value?.command)) {
      const results = value.command.map(readCommand).filter(command => command?.type === 'reportResult');
      return results.length === value.command.length
        ? row => resultsChanges(row, results, value.localTime)
        : jsonError('Not a command', 400);
    }
    const read = value ? readCommand(value.command) : null;
    if (!read) {
      return jsonError('Not a command', 400);
    }
    const command = forEvent(read, access.row);
    return row => commandChanges(row, command, value?.localTime);
  });
}
