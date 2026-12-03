/**
 * POST /api/me/setup — what a sign-in asks of an account missing its
 * username, name or Player ID ({ handle?, firstName?, lastName?, popId? },
 * each optional). An empty body is "Not now", until the next sign-in. A
 * username someone else holds (409) or past the day's changes (429) saves
 * nothing; a Player ID on another account (409) saves no name or Player ID.
 * A Player ID only fills an empty one: changing it is the profile's job,
 * which also lets go of the players the old one was (functions/api/me.ts).
 */

import { displayName } from '../../../shared/accounts/handle.js';
import { RENAME_REFUSED, renameAccount } from '../../lib/accounts/handles.js';
import { readSetup } from '../../lib/accounts/setup.js';
import { msg } from '../../../shared/i18n.js';
import { isPopId } from '../../../shared/tournament/profile.js';
import { readJsonObject } from '../../lib/api/body.js';
import { jsonError, jsonResponse, PRIVATE } from '../../lib/api/responses.js';
import type { Context } from '../../lib/auth/env.js';
import { type AccountSetup, currentAccount, signedIn, type User } from '../../lib/auth/session.js';
import { rowsChanged } from '../../lib/d1.js';
import type { D1Like } from '../../lib/types.js';

/**
 * Saves the names given, keeping any left out, and the Player ID where the
 * account has none; null when it's another account's, which the unique index
 * leaves unsaved.
 */
async function saveNames(db: D1Like, user: User, setup: AccountSetup, popId: string | null): Promise<User | null> {
  const saved = await db
    .prepare(
      'UPDATE OR IGNORE users SET first_name = COALESCE(?2, first_name), last_name = COALESCE(?3, last_name), ' +
        'pop_id = COALESCE(pop_id, ?4), setup_offered_at = ?5 WHERE id = ?1'
    )
    .bind(user.id, setup.firstName, setup.lastName, popId, Date.now())
    .run();
  if (rowsChanged(saved) === 0) {
    return null;
  }
  return {
    ...user,
    firstName: setup.firstName ?? user.firstName,
    lastName: setup.lastName ?? user.lastName,
    popId: user.popId ?? popId
  };
}

export async function onRequestPost({ request, env }: Context): Promise<Response> {
  const opened = await signedIn({ request, env }, currentAccount);
  if (opened instanceof Response) {
    return opened;
  }
  const { db, user } = opened;
  const body = (await readJsonObject(request, 512)) ?? {};
  const setup = readSetup(body);
  if (typeof setup === 'string') {
    return jsonError(setup, 400);
  }
  const popId = typeof body.popId === 'string' && body.popId.trim() ? body.popId.trim() : null;
  if (popId !== null && !isPopId(popId)) {
    return jsonError(msg('A Player ID is up to ten digits'), 400);
  }
  const refused = setup.handle ? await renameAccount(db, user, setup.handle) : null;
  if (refused) {
    return jsonError(RENAME_REFUSED[refused].error, RENAME_REFUSED[refused].status);
  }
  const saved = await saveNames(db, { ...user, handle: setup.handle ?? user.handle }, setup, popId);
  if (!saved) {
    return jsonResponse(
      { error: msg('This Player ID is on another account.'), popIdTaken: true },
      { ...PRIVATE, status: 409 }
    );
  }
  return jsonResponse({ user: { ...saved, name: displayName(saved) } }, PRIVATE);
}
