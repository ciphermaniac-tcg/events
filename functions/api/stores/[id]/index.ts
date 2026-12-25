/**
 * GET /api/stores/:id — what anyone may read about a store: where it is,
 * what it says about itself, its league nights, and its events on the site,
 * those that have not ended and those that have. Its Managers and Staff also get its phone and email,
 * and what they are in it ({ store, role, contact? }).
 * PATCH /api/stores/:id — a Manager changes what the store says about itself
 * ({ details, timeZone, place? }; shared/accounts/stores.ts), `place` being
 * where it is on the map, which the locator needs to show its league nights.
 * The league ID stays: a store moves to another league only by an Admin.
 */

import { readPlace, readStoreDetails } from '../../../../shared/accounts/stores.js';
import { isTimeZone } from '../../../../shared/tournament/timeZone.js';
import { readJsonObject } from '../../../lib/api/body.js';
import { createRateLimiter, rateLimitAddress } from '../../../lib/api/rateLimiter.js';
import { jsonError } from '../../../lib/api/responses.js';
import type { Context } from '../../../lib/auth/env.js';
import { openStore } from '../../../lib/stores/access.js';
import {
  loadStore,
  publicStore,
  saveDetails,
  storeEvents,
  storeEventsQuery,
  storePastEvents,
  storePastEventsQuery
} from '../../../lib/stores/db.js';
import { publishStores } from '../../../lib/stores/publish.js';
import { privateJson } from '../../../lib/tournaments/access.js';
import { pairedRounds } from '../../../lib/tournaments/store.js';

const rateLimiter = createRateLimiter({ windowMs: 10 * 60 * 1000, maxRequests: 600 });

export async function onRequestGet(context: Context<'id'>): Promise<Response> {
  // The store's events are read with the store and its asker: one round trip.
  const access = await openStore(context, 'anyone', (db, id) => [
    storeEventsQuery(db, id, pairedRounds('state')),
    storePastEventsQuery(db, id)
  ]);
  if (access instanceof Response) {
    return access;
  }
  if (!access.user && !rateLimiter.allows(rateLimitAddress(context.request))) {
    return jsonError('Too many requests from here. Try again shortly.', 429);
  }
  const { store, role, along } = access;
  const [events, past] = along;
  const shown = publicStore(store, storeEvents(events), storePastEvents(past, store.timeZone));
  const contact = role ? { phone: store.phone, email: store.email } : undefined;
  return privateJson({ store: shown, role, ...(contact ? { contact } : {}) });
}

export async function onRequestPatch(context: Context<'id'>): Promise<Response> {
  const access = await openStore(context, 'manager');
  if (access instanceof Response) {
    return access;
  }
  const body = await readJsonObject(context.request, 8 * 1024);
  const details = readStoreDetails(body?.details);
  const timeZone = isTimeZone(body?.timeZone) ? body.timeZone : null;
  const place = readPlace(body?.place);
  if (!details || !timeZone || place === undefined) {
    return jsonError('Check the store’s details', 400);
  }
  const saved = await saveDetails(access.db, access.store.id, { details, timeZone, place }, access.guard('manager'));
  if (!saved) {
    return jsonError('Only this store’s managers can do that', 403);
  }
  await publishStores(context);
  const store = await loadStore(access.db, access.store.id);
  return store ? privateJson({ store }) : jsonError('No such store', 404);
}
