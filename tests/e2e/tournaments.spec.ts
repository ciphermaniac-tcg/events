/**
 * The tournament pages against mocked functions: the public page shows the
 * current round's tables and a searchable field, opens a player's history,
 * ranks a combined pod per division, and never asks a signed-out player to
 * do more than sign in. The data is the hand-written mid-event .tdf fixture,
 * run through the same public-view code the function uses.
 */

import { readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { expect, type Page, type Route } from '@playwright/test';
import { test } from './network-guard';
import { deferred } from '../__utils__/deferred';
import { chunkOf } from './build-manifest';

import { applyCommand } from '../../shared/tournament/commands';
import { emptyTournament } from '../../shared/tournament/create';
import { lookupPlayers } from '../../shared/tournament/lookup';
import {
  fileReport,
  playerReport,
  type PlayerReport,
  type PlayerResult,
  reportableMatch
} from '../../shared/tournament/reports';
import { birthYear } from '../../shared/tournament/divisions';
import { seededRandom } from '../../shared/tournament/random';
import { categoryCode, parseTdf } from '../../shared/tournament/tdf';
import { readTournament } from '../../shared/tournament/validate';
import {
  assignKeys,
  DEFAULT_SETTINGS,
  isSanctioned,
  publicDecks,
  publicDivisions,
  publicTournament,
  type TournamentView
} from '../../shared/tournament/view';
import { organizerMe } from './console-fixture';

const CODE = 'ABCDEF';
const tdf = parseTdf(readFileSync(new URL('../fixtures/tdf/challenge-midevent.tdf', import.meta.url), 'utf8'));
const keys = assignKeys(tdf, {});
/** The birth year a player says beside their Player ID. */
const yearOf = (lastName: string) => String(birthYear(tdf.players.find(p => p.lastName === lastName)?.birthDate ?? ''));
const VIEW: TournamentView = {
  code: CODE,
  mode: 'tom',
  version: 4,
  updatedAt: 0,
  tournament: publicTournament(tdf, keys),
  pending: [],
  reports: [],
  divisions: publicDivisions(tdf, keys, Date.UTC(2026, 9, 3)),
  decks: publicDecks({ '7200001': 'Gardevoir ex' }, keys),
  settings: { ...DEFAULT_SETTINGS, details: 'Doors at 11', deckVisibility: 'always' },
  viewer: { role: null, me: null, via: null, signedIn: false }
};

async function mockApi(page: Page, view: TournamentView = VIEW) {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/me') {
      return route.fulfill({ json: { user: null, providers: ['google', 'discord'] } });
    }
    if (url.pathname === `/api/tournaments/${CODE}/report`) {
      const claim = route.request().postDataJSON() as {
        lookup?: boolean;
        popId?: string;
        lastName?: string;
        firstName?: string;
      };
      if (claim.lookup) {
        const candidates = lookupPlayers(tdf.players, {
          lastName: claim.lastName ?? '',
          firstName: claim.firstName
        }).map(player => ({ key: keys[player.id], firstName: player.firstName, lastName: player.lastName }));
        return route.fulfill({ json: { candidates, view } });
      }
      const player = tdf.players.find(p => p.id === claim.popId || p.lastName === claim.lastName);
      return player
        ? route.fulfill({ json: { key: keys[player.id], view } })
        : route.fulfill({ status: 404, json: { error: 'No player by that name is in this event' } });
    }
    if (url.pathname === `/api/tournaments/${CODE}`) {
      return url.searchParams.has('since') ? route.fulfill({ status: 204 }) : route.fulfill({ json: view });
    }
    return route.fulfill({ status: 404, json: { error: 'Not found' } });
  });
  return errors;
}

test('the public page names its tables for a screen reader by round and division', async ({ page }) => {
  await mockApi(page);
  await page.goto(`/t/${CODE}`);
  await expect(page.getByRole('table', { name: /^Round \d+ pairings, / })).toBeVisible();
  await page.getByRole('tab', { name: 'Standings' }).click();
  await expect(page.getByRole('table', { name: / standings$/ }).first()).toBeVisible();
});

test('the public page shows the round, finds a player and opens their history @mobile', async ({ page }) => {
  const errors = await mockApi(page);
  await page.goto(`/t/${CODE}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Fixture Challenge & Friends');
  // Once round 1 has started, the table comes first: the details go and the venue folds into the meta line.
  await expect(page.locator('.tm-details')).toHaveCount(0);
  const rows = page.locator('.tm-matches tbody tr:not(.tm-group-row)');
  await expect(rows).toHaveCount(4);
  await page.getByRole('searchbox', { name: 'Find a player' }).fill('lamarr');
  await expect(rows).toHaveCount(1);
  await page
    .getByRole('button', { name: /Hedy Lamarr/ })
    .first()
    .click();
  const sheet = page.getByRole('dialog');
  await expect(sheet).toContainText('Hedy Lamarr');
  await expect(sheet.locator('.tm-history tbody tr')).toHaveCount(2);
  await sheet.getByRole('button', { name: 'This is me' }).click();
  // Saying so takes proof: the Player ID and birth year at a sanctioned event, the last name at any other.
  const hedy = tdf.players.find(p => p.lastName === 'Lamarr');
  const [label, right, wrong] = isSanctioned(VIEW)
    ? ['Player ID', hedy?.id ?? '', '7200001']
    : ['Last name', 'Lamarr', 'Jackson'];
  if (isSanctioned(VIEW)) {
    await sheet.getByLabel('Birth year').fill(yearOf('Lamarr'));
  }
  await sheet.getByLabel(label).fill(wrong);
  await sheet.getByRole('button', { name: 'Confirm' }).click();
  await expect(sheet.locator('.tm-error')).toContainText('isn’t this player’s');
  await sheet.getByLabel(label).fill(right);
  await sheet.getByRole('button', { name: 'Confirm' }).click();
  await expect(sheet.getByRole('button', { name: 'This isn’t me' })).toBeVisible();
  await sheet.getByRole('button', { name: 'Close' }).click();
  await expect(page.locator('.tm-you-big')).toHaveText(/Table\s*2/);
  await expect(page.locator('.tm-you-who')).toContainText('Hedy Lamarr');
  // Known now, the viewer is not offered to be anyone else.
  await page.getByRole('searchbox', { name: 'Find a player' }).fill('');
  await page
    .locator('.tm-matches')
    .getByRole('button', { name: /Mary Jackson/ })
    .first()
    .click();
  await expect(sheet).toContainText('Mary Jackson');
  await expect(sheet.getByRole('button', { name: 'This is me' })).toHaveCount(0);
  await expect(sheet.getByRole('button', { name: 'This isn’t me' })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('a player another device already claimed is refused, and the sheet says why', async ({ page }) => {
  await mockApi(page);
  await page.route(`**/api/tournaments/${CODE}/report`, route =>
    route.fulfill({
      status: 409,
      json: { error: 'Another device already claimed this player. Ask staff if that’s wrong.' }
    })
  );
  await page.goto(`/t/${CODE}`);
  await page
    .locator('.tm-matches')
    .getByRole('button', { name: /Hedy Lamarr/ })
    .first()
    .click();
  const sheet = page.getByRole('dialog');
  await sheet.getByRole('button', { name: 'This is me' }).click();
  await sheet.getByLabel('Player ID').fill(tdf.players.find(p => p.lastName === 'Lamarr')?.id ?? '');
  await sheet.getByLabel('Birth year').fill(yearOf('Lamarr'));
  await sheet.getByRole('button', { name: 'Confirm' }).click();
  await expect(sheet.locator('.tm-error')).toHaveText(
    'Another device already claimed this player. Ask staff if that’s wrong.'
  );
  await expect(sheet.getByRole('button', { name: 'This isn’t me' })).toHaveCount(0);
});

/** The name Hedy Lamarr's account answers with, exactly hers. */
const HEDY = { firstName: 'Hedy', lastName: 'Lamarr' };

/**
 * An unsanctioned event as a signed-in account sees it whose name is near
 * Hedy Lamarr's: exactly hers, which yes claims her with, or a near miss.
 */
function suggestedView(exact: boolean): TournamentView {
  const hedy = tdf.players.find(p => p.lastName === 'Lamarr')!;
  const suggest = { key: keys[hedy.id]!, ...(exact ? { claim: HEDY } : {}) };
  return {
    ...VIEW,
    settings: { ...VIEW.settings, sanctioned: false },
    viewer: { role: null, me: null, via: null, signedIn: true, suggest }
  };
}

test('an account that looks to be a player is asked, and yes claims them', async ({ page }) => {
  const hedy = tdf.players.find(p => p.lastName === 'Lamarr')!;
  const view = suggestedView(true);
  await mockApi(page, view);
  const asked: Record<string, unknown>[] = [];
  await page.route(`**/api/tournaments/${CODE}/report`, route => {
    asked.push(route.request().postDataJSON() as Record<string, unknown>);
    const { viewer: _viewer, ...published } = view;
    return route.fulfill({ json: { key: keys[hedy.id], view: published, reporter: true, reportToken: 'token' } });
  });
  await page.goto(`/t/${CODE}`);
  const box = page.getByRole('region', { name: 'Your match' });
  await expect(box.getByRole('heading', { name: 'Is this you?' })).toBeVisible();
  await expect(box.locator('.tm-lookup-match')).toContainText('Hedy Lamarr');
  await expect(box.getByLabel('Last name', { exact: true })).toHaveCount(0);
  await box.getByRole('button', { name: 'That’s me' }).click();
  await expect(page.locator('.tm-you-who')).toContainText('Hedy Lamarr');
  expect(asked).toEqual([expect.objectContaining({ ...HEDY, expect: keys[hedy.id] })]);
});

test('yes to a player whose name is only near the account’s shows their table', async ({ page }) => {
  await mockApi(page, suggestedView(false));
  const asked: unknown[] = [];
  await page.route(`**/api/tournaments/${CODE}/report`, route => {
    asked.push(route.request().postDataJSON());
    return route.fulfill({ status: 500, json: { error: 'Not asked' } });
  });
  await page.goto(`/t/${CODE}`);
  await page.getByRole('button', { name: 'That’s me' }).click();
  await expect(page.locator('.tm-you-big')).toHaveText(/Table\s*2/);
  await expect(page.getByRole('button', { name: 'Report result' })).toHaveCount(0);
  expect(asked).toEqual([]);
});

test('a player’s strip shows their own record, and their name opens their sheet @mobile', async ({ page }) => {
  await mockApi(page, suggestedView(false));
  await page.goto(`/t/${CODE}`);
  await page.getByRole('button', { name: 'That’s me' }).click();
  const who = page.locator('.tm-you-who');
  await expect(who).toContainText(/Hedy Lamarr · .*\d+-\d+-\d+ · \d+ pts?/);
  await who.getByRole('button', { name: 'Hedy Lamarr' }).click();
  const sheet = page.getByRole('dialog', { name: /Hedy Lamarr/ });
  await expect(sheet).toBeVisible();
  // The tiebreakers say what they are behind a tip.
  const owp = sheet.getByRole('button', { name: /^OWP: The win percentage of the opponents you’ve faced/ });
  await owp.click();
  await expect(sheet.getByRole('tooltip').filter({ visible: true })).toHaveText(
    'The win percentage of the opponents you’ve faced, used for tiebreakers.'
  );
});

test('a new tab knows which player this device is, and a finished event lets that go a day later', async ({ page }) => {
  await mockApi(page, suggestedView(false));
  await page.goto(`/t/${CODE}`);
  await page.getByRole('button', { name: 'That’s me' }).click();
  await expect(page.locator('.tm-you-big')).toHaveText(/Table\s*2/);
  const tab = await page.context().newPage();
  await mockApi(tab, { ...VIEW, viewer: { role: null, me: null, via: null, signedIn: false } });
  await tab.goto(`/t/${CODE}`);
  await expect(tab.locator('.tm-you-big')).toHaveText(/Table\s*2/);
  const kept = () => tab.evaluate(code => localStorage.getItem(`cm-tournament-me:${code}`), CODE);
  expect(await kept()).not.toBeNull();
  const old = {
    ...VIEW,
    updatedAt: Date.now() - 2 * 24 * 60 * 60 * 1000,
    settings: { ...VIEW.settings, finished: true }
  };
  await mockApi(tab, { ...old, viewer: { role: null, me: null, via: null, signedIn: false } });
  await tab.reload();
  await expect(tab.getByRole('region', { name: 'Final results' })).toBeVisible();
  await expect.poll(kept).toBeNull();
});

test('yes to a player another device holds shows their table, and reporting stays theirs', async ({ page }) => {
  await mockApi(page, suggestedView(true));
  await page.route(`**/api/tournaments/${CODE}/report`, route =>
    route.fulfill({
      status: 409,
      json: { error: 'Another device already claimed this player. Ask staff if that’s wrong.' }
    })
  );
  await page.goto(`/t/${CODE}`);
  await page.getByRole('button', { name: 'That’s me' }).click();
  await expect(page.locator('.tm-you-big')).toHaveText(/Table\s*2/);
  await expect(page.locator('.tm-you-who')).toContainText('Hedy Lamarr');
});

test('no to a suggested player goes back to asking which player, and is remembered', async ({ page }) => {
  await mockApi(page, suggestedView(false));
  await page.goto(`/t/${CODE}`);
  await page.getByRole('button', { name: 'Not me' }).click();
  await expect(page.getByRole('heading', { name: 'Which player are you?' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Which player are you?' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Is this you?' })).toHaveCount(0);
});

test('which player are you sets Find my match level with the field beside it', async ({ page }) => {
  await mockApi(page, VIEW);
  await page.goto(`/t/${CODE}`);
  const field = await page.getByLabel('Last name', { exact: true }).boundingBox();
  const button = await page.getByRole('button', { name: 'Find my match' }).boundingBox();
  expect(button?.y).toBeCloseTo(field?.y ?? 0, 0);
  expect(button?.height).toBeCloseTo(field?.height ?? 0, 0);
});

test('once the event is done nobody is asked which player they are', async ({ page }) => {
  await mockApi(page, { ...VIEW, settings: { ...VIEW.settings, finished: true } });
  await page.goto(`/t/${CODE}`);
  await expect(page.locator('.tm-standings, .tm-matches, .tm-status').first()).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Which player are you?' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Your match' })).toHaveCount(0);
});

test('a finished event names its winner under the head, with the record and field @mobile', async ({ page }) => {
  await mockApi(page, { ...VIEW, settings: { ...VIEW.settings, finished: true } });
  await page.goto(`/t/${CODE}`);
  const final = page.getByRole('region', { name: 'Final results' });
  await expect(final).toBeVisible();
  await expect(final.locator('.tm-final-row')).not.toHaveCount(0);
  await expect(final.locator('.tm-final-name').first()).not.toBeEmpty();
  await expect(final.locator('.tm-final-field').first()).toContainText(/\d+-\d+-\d+ · \d+ pts?\d+ players?/);
});

test('retrying a lost identify response restores reporting and remembers the recovered token', async ({ page }) => {
  const view = { ...VIEW, settings: { ...VIEW.settings, playerReporting: true } };
  await mockApi(page, view);
  await publish(page, () => view);
  const mary = tdf.players.find(player => player.lastName === 'Jackson');
  const requests: { lookup?: boolean; device: string; reportToken?: string; result?: string }[] = [];
  await page.route(`**/api/tournaments/${CODE}/report`, route => {
    const body = route.request().postDataJSON() as (typeof requests)[number];
    if (body.lookup) {
      return route.fulfill({
        json: { candidates: [{ key: keys[mary?.id ?? ''], firstName: 'Mary', lastName: 'Jackson' }], view }
      });
    }
    requests.push(body);
    if (requests.length === 1) {
      return route.abort('connectionreset');
    }
    return route.fulfill({ json: { key: keys[mary?.id ?? ''], view, reporter: true, reportToken: body.device } });
  });
  await page.goto(`/t/${CODE}`);
  await page.getByLabel('Last name', { exact: true }).fill('Jackson');
  await page.getByRole('button', { name: 'Find my match' }).click();
  await page.getByRole('button', { name: 'Show table' }).click();
  await page.getByRole('button', { name: 'Report result' }).click();
  await page.getByLabel('Player ID', { exact: true }).fill(mary?.id ?? '');
  await page.getByLabel('Birth year').fill(yearOf('Jackson'));
  await page.getByRole('button', { name: 'Confirm reporting player' }).click();
  await expect(page.locator('.tm-you-panel .tm-error')).toBeVisible();
  await page.getByRole('button', { name: 'Confirm reporting player' }).click();
  await expect(page.getByRole('button', { name: 'I won', exact: true })).toBeVisible();
  expect(requests[1]?.device).toBe(requests[0]?.device);
  await page.reload();
  await page.getByRole('button', { name: 'Report result' }).click();
  await page.getByRole('button', { name: 'I won', exact: true }).click();
  await expect.poll(() => requests.at(-1)?.result).toBe('win');
  expect(requests.at(-1)?.reportToken).toBe(requests[0]?.device);
});

test('a signed-in player whose account just became the player asks once who the page says they are', async ({
  page
}) => {
  const hedy = tdf.players.find(p => p.lastName === 'Lamarr');
  const key = keys[hedy?.id ?? ''] ?? null;
  let linked = false;
  let wholeViews = 0;
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/me') {
      return route.fulfill({ json: { user: { id: 'hedy', name: 'Hedy' }, providers: [] } });
    }
    if (url.pathname === `/api/tournaments/${CODE}/report`) {
      linked = true;
      const { viewer: _viewer, ...published } = VIEW;
      return route.fulfill({ json: { key, view: published, reporter: true, linked: true } });
    }
    if (url.pathname === `/api/tournaments/${CODE}` && !url.searchParams.has('since')) {
      wholeViews += 1;
      const viewer = { role: null, me: linked ? key : null, via: linked ? 'pop' : null, signedIn: true } as const;
      return route.fulfill({ json: { ...VIEW, viewer } });
    }
    return route.fulfill({ status: 404, json: { error: 'Not found' } });
  });
  await page.goto(`/t/${CODE}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Fixture Challenge & Friends');
  expect(wholeViews).toBe(1);
  await page
    .locator('.tm-matches')
    .getByRole('button', { name: /Hedy Lamarr/ })
    .first()
    .click();
  const sheet = page.getByRole('dialog');
  await sheet.getByRole('button', { name: 'This is me' }).click();
  await sheet.getByLabel('Player ID').fill(hedy?.id ?? '');
  await sheet.getByLabel('Birth year').fill(yearOf('Lamarr'));
  await sheet.getByRole('button', { name: 'Confirm' }).click();
  await expect(sheet.getByRole('button', { name: 'This isn’t me' })).toBeVisible();
  await expect.poll(() => wholeViews).toBe(2);
});

/** The event's published file on the data origin: what the page reads first, and then polls. */
async function publish(page: Page, current: () => TournamentView) {
  await page.route(`**/tournaments/v1/${CODE}.json`, route => {
    const { viewer: _viewer, ...published } = current();
    return route.fulfill({ json: published, headers: { 'access-control-allow-origin': '*' } });
  });
}

/** The fixture with its first open table of round 2 won by player one, as the next version. */
function afterOneResult(): TournamentView {
  const next = structuredClone(VIEW);
  const open = next.tournament.pods[0]?.rounds.at(-1)?.matches.find(match => match.outcome === 'pending');
  if (!open) {
    throw new Error('the fixture has no open table');
  }
  open.outcome = 'p1';
  return { ...next, version: VIEW.version + 1 };
}

/** Word from the console in another tab that the event moved on, as lib/tournament/changes.ts sends it. */
const announce = (page: Page, version: number) =>
  page.evaluate(change => new BroadcastChannel('cm-tournament-changes').postMessage(change), { code: CODE, version });

test('a player waiting on the next pairings looks every four seconds, not ten', async ({ page }) => {
  const view = structuredClone(VIEW);
  for (const match of view.tournament.pods[0]?.rounds.at(-1)?.matches ?? []) {
    match.outcome = match.outcome === 'pending' ? 'p1' : match.outcome;
  }
  let reads = 0;
  page.on('request', request => {
    if (request.url().includes(`/tournaments/v1/${CODE}.json`)) {
      reads += 1;
    }
  });
  await page.clock.install();
  await mockApi(page, view);
  await publish(page, () => view);
  await page.goto(`/t/${CODE}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Fixture Challenge & Friends');
  const before = reads;
  await page.clock.fastForward(10_000);
  await expect.poll(() => reads).toBe(before + 1);
  await page.clock.fastForward(5_000);
  await expect.poll(() => reads).toBe(before + 2);
});

test('staff whose copy shows decks the public cannot see yet keep asking the API every ten seconds between rounds', async ({
  page
}) => {
  const view: TournamentView = {
    ...structuredClone(VIEW),
    settings: { ...VIEW.settings, deckVisibility: 'after' },
    viewer: { role: 'staff', me: null, via: null, signedIn: true }
  };
  for (const match of view.tournament.pods[0]?.rounds.at(-1)?.matches ?? []) {
    match.outcome = match.outcome === 'pending' ? 'p1' : match.outcome;
  }
  let asks = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname === `/api/tournaments/${CODE}`) {
      asks += 1;
    }
  });
  await page.clock.install();
  await mockApi(page, view);
  await page.route('**/api/me', route => route.fulfill({ json: organizerMe() }));
  await page.goto(`/t/${CODE}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Fixture Challenge & Friends');
  const before = asks;
  await page.clock.fastForward(10_000);
  await expect.poll(() => asks).toBe(before + 1);
  // The answer lands, and the next wait starts from it.
  await page.waitForTimeout(500);
  await page.clock.fastForward(5_000);
  await page.waitForTimeout(500);
  expect(asks).toBe(before + 1);
});

test('a published file that never answers gives way to the API after fifteen seconds', async ({ page }) => {
  test.setTimeout(45_000);
  await mockApi(page);
  // The connection is taken and nothing comes back, as from a stalled edge or a captive portal.
  await page.route(`**/tournaments/v1/${CODE}.json`, () => undefined);
  await page.goto(`/t/${CODE}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Fixture Challenge & Friends', {
    timeout: 25_000
  });
});

test('a read the page started that answered over fifteen seconds before the app asks is read again', async ({
  page
}) => {
  await page.clock.install();
  await mockApi(page);
  await publish(page, () => VIEW);
  let reads = 0;
  page.on('requestfinished', request => {
    if (request.url().includes(`/tournaments/v1/${CODE}.json`)) {
      reads += 1;
    }
  });
  const entry = deferred<void>();
  await page.route('**/assets/index-*.js', async route => {
    await entry.promise;
    await route.continue();
  });
  await page.goto(`/t/${CODE}`, { waitUntil: 'commit' });
  await expect.poll(() => reads).toBe(1);
  await page.clock.fastForward(16_000);
  entry.resolve();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Fixture Challenge & Friends');
  expect(reads).toBe(2);
});

test('an event link asks for the published file from the page itself, before the app code has run', async ({
  page
}) => {
  await mockApi(page);
  await publish(page, () => VIEW);
  const order: string[] = [];
  page.on('request', request => {
    if (request.url().includes(`/tournaments/v1/${CODE}.json`)) {
      order.push('published');
    }
  });
  // The app's entry held back: only the page's own script can ask for the file meanwhile.
  await page.route('**/assets/index-*.js', async route => {
    await new Promise(resolve => {
      setTimeout(resolve, 500);
    });
    order.push('entry');
    await route.continue();
  });
  await page.goto(`/t/${CODE}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Fixture Challenge & Friends');
  expect(order).toEqual(['published', 'entry']);
});

test('a player opening the page reads the published file, and asks the functions for no event', async ({ page }) => {
  await mockApi(page);
  await publish(page, () => VIEW);
  const asked: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === `/api/tournaments/${CODE}`) {
      asked.push(request.url());
    }
  });
  await page.goto(`/t/${CODE}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Fixture Challenge & Friends');
  await expect(page.locator('.tm-matches tbody tr:not(.tm-group-row)')).toHaveCount(4);
  expect(asked).toEqual([]);
});

test('a result coming in redraws its own table, and leaves the search and the other tables as they were', async ({
  page
}) => {
  let view = VIEW;
  await mockApi(page);
  await publish(page, () => view);
  await page.goto(`/t/${CODE}`);
  const rows = page.locator('.tm-matches tbody tr:not(.tm-group-row)');
  await expect(rows).toHaveCount(4);
  await expect(rows.filter({ hasText: 'In progress' })).toHaveCount(2);
  const search = page.getByRole('searchbox', { name: 'Find a player' });
  await search.focus();
  // Marked, so a row or a search box drawn again from nothing shows as one that lost its mark.
  await page.locator('.tm-matches tbody tr, .tm-public-pairings input').evaluateAll(els => {
    els.forEach(el => el.setAttribute('data-kept', ''));
  });
  view = afterOneResult();
  await announce(page, view.version);
  await expect(rows.filter({ hasText: 'In progress' })).toHaveCount(1);
  await expect(search).toBeFocused();
  await expect(search).toHaveAttribute('data-kept', '');
  await expect(page.locator('.tm-matches tbody tr:not(.tm-group-row)[data-kept]')).toHaveCount(3);
});

test('a result at another table leaves an open Report result and what was typed in it', async ({ page }) => {
  const settings = { ...VIEW.settings, playerReporting: true };
  let view: TournamentView = { ...VIEW, settings };
  await mockApi(page, view);
  await publish(page, () => view);
  await page.goto(`/t/${CODE}`);
  // Radia Perlman is at table 3; the result comes in at table 1.
  await page.getByLabel('Last name', { exact: true }).fill('Perlman');
  await page.getByRole('button', { name: 'Find my match' }).click();
  await page.getByRole('button', { name: 'Show table' }).click();
  await page.getByRole('button', { name: 'Report result' }).click();
  const id = page.getByLabel('Player ID', { exact: true });
  await id.fill('12345');
  view = { ...afterOneResult(), settings };
  await announce(page, view.version);
  await expect(page.locator('.tm-matches tbody tr:not(.tm-group-row)').filter({ hasText: 'In progress' })).toHaveCount(
    1
  );
  await expect(page.getByRole('button', { name: 'Confirm reporting player' })).toBeVisible();
  await expect(id).toHaveValue('12345');
});

test('a result coming in re-ranks the standings in place', async ({ page }) => {
  let view = VIEW;
  await mockApi(page);
  await publish(page, () => view);
  await page.goto(`/t/${CODE}?tab=standings`);
  const rows = page.locator('.tm-standings tbody tr');
  await expect(rows).toHaveCount(8);
  const search = page.getByRole('searchbox', { name: 'Find a player' });
  await search.focus();
  await page.locator('.tm-standings tbody tr, .tm-standings-bar input').evaluateAll(els => {
    els.forEach(el => el.setAttribute('data-kept', ''));
  });
  const before = await rows.allInnerTexts();
  view = afterOneResult();
  await announce(page, view.version);
  await expect.poll(() => rows.allInnerTexts()).not.toEqual(before);
  await expect(search).toBeFocused();
  await expect(page.locator('.tm-standings tbody tr[data-kept]')).toHaveCount(8);
});

test('a result coming in leaves the big screen’s other tables where they were', async ({ page }) => {
  let view = VIEW;
  await mockApi(page);
  await publish(page, () => view);
  await page.goto(`/t/${CODE}?screen=1`);
  const tables = page.locator('.tm-screen-tables li');
  await expect(tables).toHaveCount(4);
  await expect(page.locator('.tm-screen-tables li.is-done')).toHaveCount(1);
  await page.locator('.tm-screen-pod, .tm-screen-tables li').evaluateAll(els => {
    els.forEach(el => el.setAttribute('data-kept', ''));
  });
  view = afterOneResult();
  await announce(page, view.version);
  await expect(page.locator('.tm-screen-tables li.is-done')).toHaveCount(2);
  await expect(page.locator('.tm-screen-pod[data-kept]')).toHaveCount(1);
  await expect(page.locator('.tm-screen-tables li[data-kept]')).toHaveCount(3);
});

test('standings rank a combined pod per division', async ({ page }) => {
  await mockApi(page);
  await page.goto(`/t/${CODE}?tab=standings`);
  await expect(page.locator('.tm-subhead')).toHaveText(['Juniors', 'Masters']);
  await expect(page.locator('.tm-standings').last().locator('tbody tr')).toHaveCount(7);
});

test('signing in from an event page comes back to that event', async ({ page }) => {
  await mockApi(page);
  await page.goto(`/t/${CODE}?tab=standings`);
  await page.locator('.site-head').getByRole('link', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(new RegExp(`/sign-in\\?next=%2Ft%2F${CODE}%3Ftab%3Dstandings$`));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sign in');
  await expect(page).toHaveTitle('Sign in — Ciphermaniac Events');
  await expect(page.getByRole('link', { name: 'Sign in with Google' })).toHaveAttribute(
    'href',
    `/api/auth/login/google?next=${encodeURIComponent(`/t/${CODE}?tab=standings`)}`
  );
});

test('the old /host address opens the home page at the root, query and all', async ({ page }) => {
  await mockApi(page);
  await page.goto('/host?tab=organizing');
  await expect(page).toHaveURL(/:\d+\/\?tab=organizing$/);
  await expect(page.getByRole('link', { name: 'Ciphermaniac Events' })).toBeVisible();
});

test('a signed-out organizer is offered sign-in, not a console @mobile', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  // The site's own head, and none of the main site's nav.
  await expect(page.getByRole('link', { name: 'Ciphermaniac Events' })).toHaveAttribute('href', '/');
  await expect(page.getByRole('link', { name: 'Cards', exact: true })).toHaveCount(0);
  // The sample event plays on the real engine, opening already paired on the big screen (set aside on a phone).
  const screen = page.locator('.tm-hs');
  await expect(screen.locator('.tm-hs-tables li')).toHaveCount(6);
  await expect(screen.locator('.tm-hs-status')).toContainText('Round 1 of 5');
  // The head's Sign in opens the sign-in page, which comes back home.
  await page.locator('.site-head-signin').click();
  await expect(page).toHaveURL(/\/sign-in\?next=%2F$/);
  const google = page.getByRole('link', { name: 'Sign in with Google' }).first();
  await expect(google).toHaveAttribute('href', '/api/auth/login/google?next=%2F');
  await expect(page.getByRole('link', { name: 'Sign in with Discord' }).first()).toBeVisible();
  // The server has to see the click: the client router must not take it as one of its own routes.
  const login = page.waitForRequest(
    request => request.isNavigationRequest() && new URL(request.url()).pathname === '/api/auth/login/google'
  );
  await google.click();
  await login;
});

async function mockOrganizer(page: Page) {
  const submissions: unknown[] = [];
  await page.route('**/api/**', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/me') {
      return route.fulfill({
        json: {
          user: {
            id: 'organizer',
            name: 'Organizer',
            role: null,
            stores: [
              {
                id: 'store-1',
                name: 'Test Games',
                leagueId: '1000001',
                status: 'active',
                timeZone: 'America/Chicago',
                role: 'manager'
              }
            ]
          },
          providers: []
        }
      });
    }
    if (pathname === '/api/tournaments' && route.request().method() === 'POST') {
      submissions.push(route.request().postDataJSON());
      return route.fulfill({ status: 400, json: { error: 'Fixture submission' } });
    }
    return route.fulfill({ json: { tournaments: [] } });
  });
  return submissions;
}

test('the sign-in page sends someone already signed in on to where they came from', async ({ page }) => {
  await mockOrganizer(page);
  await page.goto('/sign-in?next=%2Fsettings');
  await expect(page).toHaveURL(/\/settings$/);
  await page.goto('/sign-in?next=%2Fsign-in');
  await expect(page).toHaveURL(/:\d+\/$/);
});

test('sanctioned setup requires Play! Tools confirmation; local setup skips it @mobile', async ({ page }) => {
  const submissions = await mockOrganizer(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'Start an event' }).click();
  const create = page.getByRole('button', { name: 'Create event' });
  const confirmation = page.getByRole('checkbox', { name: 'I’ve created this event in Play! Tools' });
  await expect(create).toBeDisabled();
  await page.getByRole('textbox', { name: 'Event name' }).fill('Tuesday League');
  // A store that sanctions starts at a League Cup, which always is sanctioned.
  await expect(page.getByRole('combobox', { name: 'Event type', exact: true })).toHaveValue('cup');
  await expect(confirmation).not.toBeChecked();
  await expect(create).toBeDisabled();
  await page.getByRole('combobox', { name: 'Event type', exact: true }).selectOption('local');
  await expect(create).toBeEnabled();
  await expect(confirmation).toHaveCount(0);
  const sanctioned = page.getByRole('checkbox', { name: 'Sanctioned', exact: true });
  await sanctioned.check();
  await expect(confirmation).not.toBeChecked();
  await expect(create).toBeDisabled();
  const reason = page.locator('.tm-setup-foot').getByText('Confirm the event is in Play! Tools to create it');
  await expect(reason).toBeVisible();
  await expect(page.getByRole('link', { name: 'Play! Tools', exact: true })).toHaveAttribute(
    'href',
    'https://play-tools.pokemon.com/'
  );
  await expect(page.getByRole('link', { name: 'Sanctioning guide' })).toHaveAttribute(
    'href',
    'https://play-tools.pokemon.com/guide'
  );
  // A programmatic submit must obey the same gate as the disabled button.
  await page.locator('.tm-setup').evaluate(form => form.dispatchEvent(new Event('submit', { bubbles: true })));
  expect(submissions).toEqual([]);
  await confirmation.check();
  await expect(create).toBeEnabled();
  await expect(reason).toHaveCount(0);
  await confirmation.uncheck();
  await expect(create).toBeDisabled();
  await sanctioned.uncheck();
  await expect(confirmation).toHaveCount(0);
  await expect(create).toBeEnabled();
  // A League Cup is always sanctioned, so it is not asked.
  await page.getByRole('combobox', { name: 'Event type', exact: true }).selectOption('cup');
  await expect(sanctioned).toHaveCount(0);
  await confirmation.check();
  await create.click();
  await expect(page.locator('.tm-error')).toHaveText('Fixture submission');
  expect(submissions).toEqual([
    expect.objectContaining({
      name: 'Tuesday League',
      eventType: 'cup',
      settings: expect.objectContaining({ sanctioned: true })
    })
  ]);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Start an event' }).click();
  await expect(confirmation).toBeChecked();
});

for (const [eventType, label] of [
  ['local', 'Local'],
  ['prerelease', 'Prerelease']
] as const) {
  test(`${label} setup sends the selected kind @mobile`, async ({ page }) => {
    const submissions = await mockOrganizer(page);
    await page.goto('/');
    await page.getByRole('button', { name: 'Start an event' }).click();
    await page.getByRole('textbox', { name: 'Event name' }).fill('Synthetic');
    const kinds = page.getByRole('combobox', { name: 'Event type', exact: true });
    await kinds.selectOption({ label });
    await expect(kinds).toHaveValue(eventType);
    await page.getByRole('button', { name: 'Create event' }).click();
    await expect(page.locator('.tm-error')).toHaveText('Fixture submission');
    // Brought into view, a field lands clear of the sticky head bar.
    const top = await kinds.evaluate(el => {
      el.scrollIntoView();
      return el.getBoundingClientRect().top - document.querySelector('.site-head')!.getBoundingClientRect().bottom;
    });
    expect(top).toBeGreaterThanOrEqual(0);
    expect(submissions).toEqual([expect.objectContaining({ eventType, name: 'Synthetic' })]);
  });
}

test('a TOM sanction ID shows an unchecked confirmation; an unsanctioned file skips it', async ({ page }) => {
  await mockOrganizer(page);
  // Use the upload fallback, so the test supplies a file without an OS picker.
  await page.addInitScript(() => {
    Object.defineProperty(window, 'showOpenFilePicker', { value: undefined });
  });
  await page.goto('/');
  const buffer = readFileSync(new URL('../fixtures/tdf/challenge-midevent.tdf', import.meta.url));
  await page.locator('input[type="file"]').setInputFiles({ name: 'challenge.tdf', mimeType: 'text/xml', buffer });
  const confirmation = page.getByRole('checkbox', { name: 'I’ve created this event in Play! Tools' });
  const create = page.getByRole('button', { name: 'Create event' });
  await expect(confirmation).not.toBeChecked();
  await expect(create).toBeDisabled();
  await confirmation.check();
  await expect(create).toBeEnabled();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.locator('input[type="file"]').setInputFiles({
    name: 'local.tdf',
    mimeType: 'text/xml',
    buffer: Buffer.from(buffer.toString().replace('<id>26-09-000456</id>', '<id></id>'))
  });
  await expect(confirmation).toHaveCount(0);
  await expect(create).toBeEnabled();
});

test('a sanctioned setup asks who pairs: TOM goes on from its file, and Ciphermaniac comes back', async ({ page }) => {
  await mockOrganizer(page);
  await page.addInitScript(source => {
    Object.assign(window, {
      showOpenFilePicker: async () => [{ name: 'event.tdf', getFile: async () => new File([source], 'event.tdf') }]
    });
  }, TDF_SOURCE);
  await page.goto('/');
  await page.getByRole('button', { name: 'Start an event' }).click();
  // The League Cup it starts at is sanctioned.
  const pairing = page.getByRole('radiogroup', { name: 'Pairing and results', exact: true });
  await expect(pairing.getByRole('radio', { name: 'Ciphermaniac', exact: true })).toHaveAttribute(
    'aria-checked',
    'true'
  );
  await expect(page.getByRole('button', { name: /^Where rounds are paired and results are kept\./ })).toHaveCount(1);
  await pairing.getByRole('radio', { name: 'TOM', exact: true }).click();
  await expect(page.getByText('From the .tdf')).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Event name' })).toHaveCount(0);
  await expect(page.getByLabel('Format')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Create event' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Link .tdf file' }).click();
  await expect(page.locator('.tm-setup-file')).toContainText('Fixture Challenge');
  await expect(pairing.getByRole('radio', { name: 'TOM', exact: true })).toHaveAttribute('aria-checked', 'true');
  await pairing.getByRole('radio', { name: 'Ciphermaniac', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Event name' })).toBeVisible();
  await expect(pairing.getByRole('radio', { name: 'Ciphermaniac', exact: true })).toHaveAttribute(
    'aria-checked',
    'true'
  );
  await page.getByRole('combobox', { name: 'Event type', exact: true }).selectOption('local');
  await expect(pairing).toHaveCount(0);
});

test('a sanctioned setup narrowed past where TOM runs goes back to pairing here', async ({ page }) => {
  await mockOrganizer(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'Start an event' }).click();
  const pairing = page.getByRole('radiogroup', { name: 'Pairing and results', exact: true });
  await pairing.getByRole('radio', { name: 'TOM', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Create event' })).toHaveCount(0);
  await page.setViewportSize({ width: 600, height: 800 });
  await expect(pairing).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Event name' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create event' })).toBeVisible();
});

test('a TOM setup reached from a Swiss one keeps the store picked there', async ({ page }) => {
  await mockOrganizer(page);
  await page.route('**/api/me', route =>
    route.fulfill({
      json: {
        user: {
          id: 'organizer',
          name: 'Organizer',
          role: null,
          stores: ['store-1', 'store-2'].map((id, i) => ({
            id,
            name: `Test Games ${i + 1}`,
            leagueId: `100000${i + 1}`,
            status: 'active',
            timeZone: 'America/Chicago',
            role: 'manager'
          }))
        },
        providers: []
      }
    })
  );
  await page.addInitScript(source => {
    Object.assign(window, {
      showOpenFilePicker: async () => [{ name: 'event.tdf', getFile: async () => new File([source], 'event.tdf') }]
    });
  }, TDF_SOURCE);
  await page.goto('/');
  await page.getByRole('button', { name: 'Start an event' }).click();
  await page.getByRole('combobox', { name: 'Run as' }).selectOption('store-2');
  await page
    .getByRole('radiogroup', { name: 'Pairing and results', exact: true })
    .getByRole('radio', { name: 'TOM', exact: true })
    .click();
  await page.getByRole('button', { name: 'Link .tdf file' }).click();
  await expect(page.locator('.tm-setup-file')).toContainText('Fixture Challenge');
  await expect(page.getByRole('combobox', { name: 'Run as' })).toHaveValue('store-2');
});

test('the big screen hides the site chrome and shows a QR code to the event', async ({ page }) => {
  await mockApi(page);
  await page.goto(`/t/${CODE}?screen=1`);
  // One row per table in order, then the bye: round 2 seats seven players at three tables.
  const rows = page.locator('.tm-screen-tables li');
  await expect(rows).toHaveCount(4);
  await expect(rows.first().locator('.tm-screen-table')).toHaveText('1');
  await expect(page.locator('.topnav')).toBeHidden();
  await expect(page.getByRole('img', { name: 'Event page QR code' })).toBeVisible();
});

test('the big screen remembers its scroll speed, cycled with S', async ({ page }) => {
  await mockApi(page);
  await page.goto(`/t/${CODE}?screen=1`);
  await expect(page.getByRole('radio', { name: 'Slow' })).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('s');
  await expect(page.getByRole('radio', { name: 'Moderate' })).toHaveAttribute('aria-checked', 'true');
  await page.reload();
  await expect(page.getByRole('radio', { name: 'Moderate' })).toHaveAttribute('aria-checked', 'true');
});

test('before round 1 the big screen lists everyone registered by first name, beside the QR code', async ({ page }) => {
  const unpaired = { ...VIEW.tournament, pods: VIEW.tournament.pods.map(pod => ({ ...pod, rounds: [] })) };
  await mockApi(page, { ...VIEW, tournament: unpaired });
  await page.goto(`/t/${CODE}?screen=1`);
  const players = VIEW.tournament.players
    .filter(p => p.droppedAfter === null)
    .sort((a, b) => a.firstName.localeCompare(b.firstName) || a.lastName.localeCompare(b.lastName));
  await expect(page.locator('.tm-screen-registered li')).toHaveCount(players.length);
  // The list scrolls itself, and a keyboard can reach it to scroll it too.
  await expect(page.getByRole('region', { name: 'Players' })).toHaveAttribute('tabindex', '0');
  await expect(page.locator('.tm-screen-registered li').first()).toHaveText(
    `${players[0]?.firstName} ${players[0]?.lastName}`
  );
  await expect(page.locator('.tm-screen-status')).toHaveText(`Registration · ${players.length} players`);
  await expect(page.locator('.tm-screen-join.is-large').getByRole('img', { name: 'Event page QR code' })).toBeVisible();
});

test('the big screen never draws decks the public cannot see yet, even from a staff copy of the event', async ({
  page
}) => {
  // The end of the Swiss rounds, before the top cut: standings on the screen, decks kept until the event ends.
  const played = structuredClone(VIEW);
  for (const match of played.tournament.pods[0]?.rounds.at(-1)?.matches ?? []) {
    match.outcome = match.outcome === 'pending' ? 'p1' : match.outcome;
  }
  const staffCopy: TournamentView = {
    ...played,
    mode: 'swiss',
    settings: { ...VIEW.settings, deckVisibility: 'after', finished: false, roundCap: 2 },
    viewer: { role: 'owner', me: null, via: null, signedIn: true }
  };
  expect(Object.values(staffCopy.decks)).toContain('Gardevoir ex');
  await mockApi(page, staffCopy);
  await page.goto(`/t/${CODE}?screen=1`);
  await expect(page.locator('.tm-screen-standings').first()).toBeVisible();
  await expect(page.locator('.tm-screen-deck')).toHaveCount(0);
  await expect(page.getByText('Gardevoir ex')).toHaveCount(0);
});

test('once the event ends the big screen shows the standings', async ({ page }) => {
  await mockApi(page, { ...VIEW, settings: { ...VIEW.settings, finished: true } });
  await page.goto(`/t/${CODE}?screen=1`);
  await expect(page.locator('.tm-screen-tables')).toHaveCount(0);
  const first = page.locator('.tm-screen-standings tbody tr').first();
  await expect(first.locator('.tm-screen-place')).toHaveText('1');
  await expect(page.locator('.tm-screen-deck-name')).toHaveText('Gardevoir ex');
  const place = await first.locator('.tm-screen-place').boundingBox();
  const name = await first.locator('.tm-screen-player').boundingBox();
  expect((name?.x ?? 0) - ((place?.x ?? 0) + (place?.width ?? 0))).toBeGreaterThanOrEqual(0);
});

/** A Cup of nine Masters and three Seniors paired together, its four Swiss rounds played and its top cut not yet paired. */
function cupAfterSwiss(): TournamentView {
  const ctx = { now: 0, localTime: '11/08/2026 12:00:00', season: 2027, random: seededRandom(3) };
  const step = (t: ReturnType<typeof emptyTournament>, command: Parameters<typeof applyCommand>[1]) => {
    const result = applyCommand(t, command, ctx);
    if (!result.ok) {
      throw new Error(result.error);
    }
    return result.tournament;
  };
  let t = emptyTournament({ name: 'Sunday Cup', eventType: 'cup', startDate: '11/08/2026' });
  for (let i = 0; i < 12; i++) {
    const birthDate = i < 9 ? '02/27/1990' : '02/27/2013';
    t = step(t, {
      type: 'addPlayer',
      player: { firstName: `P${i}`, lastName: 'Test', id: String(100 + i), birthDate }
    });
  }
  for (let round = 1; round <= 4; round++) {
    t = step(t, { type: 'pairRound', pod: t.pods[0]!.category });
    for (const m of t.pods[0]!.rounds.at(-1)!.matches.filter(match => match.outcome === 'pending')) {
      const { table, p1, p2 } = m;
      t = step(t, { type: 'reportResult', pod: t.pods[0]!.category, round, table, p1, p2, outcome: 'p1' });
    }
  }
  const cupKeys = assignKeys(t, {});
  return {
    ...VIEW,
    mode: 'swiss',
    tournament: publicTournament(t, cupKeys),
    divisions: publicDivisions(t, cupKeys, Date.UTC(2026, 10, 8)),
    decks: {},
    settings: { ...DEFAULT_SETTINGS, sanctioned: true }
  };
}

test('once the Swiss rounds are played the big screen shows who makes the top cut', async ({ page }) => {
  await mockApi(page, cupAfterSwiss());
  await page.goto(`/t/${CODE}?screen=1`);
  await expect(page.locator('.tm-screen-tables')).toHaveCount(0);
  const pods = page.locator('.tm-screen-pod');
  await expect(pods).toHaveCount(2);
  const masters = pods.first();
  await expect(masters).toContainText('Masters', { useInnerText: true });
  await expect(masters.locator('tbody tr')).toHaveCount(10);
  await expect(masters.locator('tr.tm-screen-cut')).toHaveText('Top 4');
  await expect(masters.locator('tbody tr').nth(4)).toHaveClass('tm-screen-cut');
  // Three Seniors are too few for a top cut of their own.
  await expect(pods.filter({ hasText: 'Seniors' }).locator('tr.tm-screen-cut')).toHaveCount(0);
});

test('before round 1 the public page lists everyone registered @mobile', async ({ page }) => {
  const unpaired = { ...VIEW.tournament, pods: VIEW.tournament.pods.map(pod => ({ ...pod, rounds: [] })) };
  await mockApi(page, { ...VIEW, tournament: unpaired });
  await page.goto(`/t/${CODE}`);
  const players = VIEW.tournament.players.filter(p => p.droppedAfter === null);
  await expect(page.locator('.tm-status')).toHaveText(`Registration · ${players.length} players`);
  await expect(page.locator('.tm-registered li')).toHaveCount(players.length);
  // Counted once: the meta line leaves the count to the status line until round 1.
  expect(await page.locator('.tm-hero').innerText()).not.toMatch(/players[\s\S]*players/);
});

test('the player sheet keeps Tab inside it until it closes', async ({ page }) => {
  await mockApi(page);
  await page.goto(`/t/${CODE}`);
  await page.locator('.tm-matches tbody tr:not(.tm-group-row)').first().getByRole('button').first().click();
  const sheet = page.getByRole('dialog');
  await expect(sheet).toBeVisible();
  for (let i = 0; i < 12; i += 1) {
    await page.keyboard.press('Tab');
    expect(await sheet.evaluate(el => el.contains(document.activeElement))).toBe(true);
  }
  await page.keyboard.press('Shift+Tab');
  expect(await sheet.evaluate(el => el.contains(document.activeElement))).toBe(true);
  // The page behind is inert, as a native modal's is: assistive tech reaches only the sheet.
  const tabs = page.getByRole('tablist', { name: 'Event sections' });
  await expect(page.locator('.site-head')).toHaveJSProperty('inert', true);
  await expect(page.locator('.tabs')).toHaveJSProperty('inert', true);
  expect(await page.getByRole('heading', { level: 1 }).evaluate(el => el.closest('[inert]') !== null)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect(page.locator('.tabs')).toHaveJSProperty('inert', false);
  await expect(tabs).toBeVisible();
});

test('a result coming in leaves a reader scrolled down the page where they were', async ({ page }) => {
  let view = VIEW;
  await mockApi(page);
  await publish(page, () => view);
  await page.goto(`/t/${CODE}`);
  const rows = page.locator('.tm-matches tbody tr:not(.tm-group-row)');
  await expect(rows.filter({ hasText: 'In progress' })).toHaveCount(2);
  // Room to scroll past the tabs, as a field of hundreds gives.
  const at = await page.evaluate(() => {
    document.body.style.paddingBottom = '4000px';
    window.scrollTo(0, document.documentElement.scrollHeight);
    return window.scrollY;
  });
  const tabs = page.getByRole('tablist', { name: 'Event sections' });
  await expect(tabs).not.toBeInViewport();
  view = afterOneResult();
  await announce(page, view.version);
  await expect(rows.filter({ hasText: 'In progress' })).toHaveCount(1);
  // A smooth scroll would have started within a few frames of the redraw.
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => window.scrollY)).toBe(at);
});

test('tabs clipped by a narrow strip bring the one picked into view along it', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await mockApi(page);
  await page.goto(`/t/${CODE}`);
  // Narrower than its tabs, as a phone's strip is once an event has every tab.
  await page.addStyleTag({ content: '.tabs { max-width: 140px; }' });
  const all = page.getByRole('tablist', { name: 'Event sections' }).getByRole('tab');
  const last = all.last();
  await expect(last).not.toBeInViewport({ ratio: 1 });
  await all.first().focus();
  await page.keyboard.press('End');
  await expect(last).toHaveAttribute('aria-selected', 'true');
  await expect(last).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test('a first load that fails offers Try again, which loads the event', async ({ page }) => {
  await mockApi(page);
  let failing = true;
  await page.route(`**/api/tournaments/${CODE}`, route =>
    failing ? route.fulfill({ status: 500, json: { error: 'Something went wrong' } }) : route.fallback()
  );
  await page.goto(`/t/${CODE}`);
  const retry = page.getByRole('button', { name: 'Try again' });
  await expect(retry).toBeVisible();
  failing = false;
  await retry.click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Fixture Challenge & Friends');
});

const TDF_SOURCE = readFileSync(new URL('../fixtures/tdf/challenge-midevent.tdf', import.meta.url), 'utf8');

/** A signed-in organizer's console for the TOM event, with a browser that can link files. */
/** The console's copy of the TOM event the file below holds. */
const tomManage = () => ({
  ...VIEW,
  lastImportAt: Date.parse('2026-10-14T12:00:00Z'),
  tournament: tdf,
  decks: {},
  settings: DEFAULT_SETTINGS,
  role: 'owner',
  staffToken: 'invite',
  store: 'store-1'
});

type Answer = { status: number; json: unknown };
type SyncAnswer = Answer | null;

/** A console following a linked file; `sync` answers each sync, and null leaves one hanging. */
async function tomConsole(
  page: Page,
  sync: (body: string) => SyncAnswer | Promise<SyncAnswer>,
  { manage = tomManage(), following = true }: { manage?: unknown; following?: boolean } = {}
) {
  await page.addInitScript(source => {
    const kept = sessionStorage.getItem('tdfFile');
    const file = kept
      ? (JSON.parse(kept) as { modified: number; lost: string | null; text: string; reads: number })
      : { modified: 1, lost: null as string | null, text: source, reads: 0 };
    addEventListener('pagehide', () => sessionStorage.setItem('tdfFile', JSON.stringify(file)));
    Object.assign(window, {
      tdfFile: file,
      showOpenFilePicker: async () => [
        {
          name: 'event.tdf',
          getFile: async () => {
            file.reads += 1;
            // `lost` names the error the browser throws: taken back (NotAllowedError) or moved (NotFoundError).
            if (file.lost) {
              throw new DOMException('The file cannot be read', file.lost);
            }
            return new File([file.text], 'event.tdf', { lastModified: file.modified });
          },
          createWritable: async () => ({
            write: async (text: string) => {
              file.text = text;
              file.modified += 1;
            },
            close: async () => undefined
          }),
          queryPermission: async () => 'granted',
          requestPermission: async () => 'granted'
        }
      ]
    });
  }, TDF_SOURCE);
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/me') {
      return route.fulfill({ json: organizerMe({ publicProfile: false, profileName: 'real' }) });
    }
    if (url.pathname === `/api/tournaments/${CODE}/manage`) {
      return url.searchParams.has('since') ? route.fulfill({ status: 204 }) : route.fulfill({ json: manage });
    }
    if (url.pathname === `/api/tournaments/${CODE}/sync`) {
      return Promise.resolve(sync(route.request().postData() ?? '')).then(answer =>
        answer ? route.fulfill(answer) : undefined
      );
    }
    return route.fulfill({ status: 404, json: { error: 'Not found' } });
  });
  if (!following) {
    await page.addInitScript(() => Object.defineProperty(window, 'showOpenFilePicker', { value: undefined }));
  }
  await page.goto(`/host/${CODE}`);
  if (following) {
    await page.getByRole('button', { name: 'Link .tdf file' }).click();
  }
}

const synced = () => ({ status: 200, json: { ...tomManage(), version: 5, revision: 'next' } });

/** The Settings tab's TOM section, where the file is read again, swapped for another or unlinked. */
async function tomFile(page: Page) {
  await page.getByRole('tab', { name: 'Settings' }).click();
  return page.getByRole('region', { name: 'TOM', exact: true });
}

/** How long ago TOM saved, in the console's head. */
const saved = (page: Page) => page.locator('.tm-saved');

/** The open tables of the file's latest round, with results entered on the site that TOM does not have yet. */
function openPending() {
  const pod = tdf.pods[0]!;
  const round = pod.rounds.at(-1)!;
  return round.matches
    .filter(m => m.p2 !== null && m.outcome === 'pending')
    .map(m => ({
      pod: pod.category,
      round: round.number,
      table: m.table,
      p1: m.p1,
      p2: m.p2,
      outcome: 'p1' as const,
      at: 0
    }));
}

/** Both players' agreeing reports of each result, from two devices, as players file them. */
const agreeing = (results: ReturnType<typeof openPending>) =>
  results.flatMap(result => [
    { ...result, by: result.p1, device: `phone-${result.p1}` },
    { ...result, by: result.p2 ?? '', device: `phone-${result.p2}` }
  ]);

/** TOM saves its file: the same text, unless `text` says otherwise, at a later modified time. */
const tomSaves = (page: Page, text?: string) =>
  page.evaluate(next => {
    const file = (window as unknown as { tdfFile: { text: string; modified: number } }).tdfFile;
    file.text = next ?? file.text;
    file.modified = Math.max(file.modified + 1, Date.now());
  }, text);

test('a TOM console’s round status wraps on a narrow phone rather than running off it @mobileOnly', async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await tomConsole(page, () => ({ status: 409, json: { error: 'The site has a different copy of this event.' } }));
  const lead = page.locator('.tm-meta-lead');
  await expect(lead).toContainText('reconnect the .tdf to keep players updated');
  const box = (await lead.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(320);
});

test('a TOM console stops following its file when another copy was synced over it, and asks before replacing it', async ({
  page
}) => {
  let syncs = 0;
  await tomConsole(page, () => {
    syncs += 1;
    return { status: 409, json: { error: 'The site has a different copy of this event.' } };
  });
  await expect(page.getByText('The site has a different copy of this event.')).toBeVisible();
  await expect(page.locator('.hero-meta')).toContainText('reconnect the .tdf to keep players updated');
  await page.getByRole('button', { name: 'Reconnect event.tdf' }).click();
  const dialog = page.getByRole('dialog', { name: 'Replace the site’s copy with event.tdf?' });
  await expect(dialog).toContainText('Another device synced this event at');
  await expect(dialog).toContainText('replaces that copy with event.tdf from this computer.');
  await dialog.getByRole('button', { name: 'Keep' }).click();
  await expect(dialog).toBeHidden();
  expect(syncs).toBe(1);
  await page.getByRole('button', { name: 'Reconnect event.tdf' }).click();
  await dialog.getByRole('button', { name: 'Replace' }).click();
  await expect.poll(() => syncs).toBe(2);
});

test('a linked file missing a round the site’s copy has waits to be reconnected instead of replacing it', async ({
  page
}) => {
  let syncs = 0;
  // The site holds a later copy: a round the file does not have yet.
  const later = {
    ...tdf,
    pods: tdf.pods.map(pod => {
      const last = pod.rounds.at(-1)!;
      return { ...pod, rounds: [...pod.rounds, { ...last, number: last.number + 1 }] };
    })
  };
  await tomConsole(
    page,
    () => {
      syncs += 1;
      return synced();
    },
    { manage: { ...tomManage(), tournament: later } }
  );
  await expect(page.locator('.hero-meta')).toContainText('reconnect the .tdf to keep players updated');
  expect(syncs).toBe(0);
  await page.getByRole('button', { name: 'Reconnect event.tdf' }).click();
  const dialog = page.getByRole('dialog', { name: 'Replace the site’s copy with event.tdf?' });
  await expect(dialog).toContainText('event.tdf is missing rounds or results the site’s copy has.');
  await expect(dialog).not.toContainText('Another device');
  await dialog.getByRole('button', { name: 'Replace' }).click();
  await expect.poll(() => syncs).toBe(1);
});

test('a linked file saved by a clock behind the site’s is followed when it holds more than the site’s copy', async ({
  page
}) => {
  let syncs = 0;
  // The file's modified time (1) is long before the site's import, but the site's copy lacks the file's last player.
  const earlier = { ...tdf, players: tdf.players.slice(0, -1) };
  await tomConsole(
    page,
    () => {
      syncs += 1;
      return synced();
    },
    { manage: { ...tomManage(), tournament: earlier } }
  );
  await expect.poll(() => syncs).toBe(1);
  await expect(page.locator('.hero-meta')).not.toContainText('reconnect the .tdf');
});

test('a linked file older than the site’s copy but holding the same event keeps being followed', async ({ page }) => {
  let syncs = 0;
  // The site's copy as the functions store it: the same event, its fields in the order readTournament writes them.
  const stored = readTournament(JSON.parse(JSON.stringify(tdf)) as unknown);
  await tomConsole(
    page,
    () => {
      syncs += 1;
      return synced();
    },
    { manage: { ...tomManage(), tournament: stored } }
  );
  await expect.poll(() => syncs).toBe(1);
  await expect(page.locator('.hero-meta')).not.toContainText('reconnect the .tdf');
});

test('a TOM console sends nothing of its file while the event has ended', async ({ page }) => {
  let syncs = 0;
  await tomConsole(
    page,
    () => {
      syncs += 1;
      return synced();
    },
    {
      manage: { ...tomManage(), settings: { ...DEFAULT_SETTINGS, finished: true } }
    }
  );
  const file = await tomFile(page);
  await expect(file.getByRole('button', { name: 'Refresh .tdf' })).toBeVisible();
  await page.evaluate(() => {
    const file = (window as unknown as { tdfFile: { text: string; modified: number } }).tdfFile;
    file.text = file.text.replace('Fixture Challenge', 'Saved After');
    file.modified = 2;
  });
  const reads = () => page.evaluate(() => (window as unknown as { tdfFile: { reads: number } }).tdfFile.reads);
  const before = await reads();
  await file.getByRole('button', { name: 'Refresh .tdf' }).click();
  // A sync only ever follows a read of the file, and a refresh starts its read as it is clicked.
  expect(await reads()).toBe(before);
  expect(syncs).toBe(0);
});

test('a TOM console holds off results when the browser takes back the file', async ({ page }) => {
  await tomConsole(page, () => ({ status: 200, json: { ...tomManage(), version: 5, revision: 'next' } }));
  await expect(saved(page)).toContainText('Saved by TOM');
  await page.evaluate(() => {
    (window as unknown as { tdfFile: { lost: string } }).tdfFile.lost = 'NotAllowedError';
  });
  await expect(page.getByRole('button', { name: 'Allow access to event.tdf' })).toBeVisible();
  await expect(saved(page)).toContainText('event.tdf needs access again');
  await expect(page.locator('.hero-meta')).toContainText('allow access to the .tdf to keep players updated');
});

test('a TOM console whose file was moved asks for it to be picked again', async ({ page }) => {
  let syncs = 0;
  await tomConsole(page, () => {
    syncs += 1;
    return synced();
  });
  await expect(saved(page)).toContainText('Saved by TOM');
  await page.evaluate(() => {
    (window as unknown as { tdfFile: { lost: string } }).tdfFile.lost = 'NotFoundError';
  });
  await expect(saved(page)).toContainText('event.tdf can’t be read');
  await expect(page.locator('.hero-meta')).toContainText('pick the .tdf again to keep players updated');
  await page.evaluate(() => {
    (window as unknown as { tdfFile: { lost: null; modified: number } }).tdfFile.lost = null;
  });
  // Picking it again opens the file picker, here the same file found again.
  await page.getByRole('button', { name: 'Pick event.tdf again' }).click();
  await expect(page.getByRole('button', { name: 'Pick event.tdf again' })).toHaveCount(0);
  await expect.poll(() => syncs).toBe(2);
});

test('a TOM upload saved before the site’s copy asks before replacing it', async ({ page }, testInfo) => {
  let syncs = 0;
  await tomConsole(
    page,
    () => {
      syncs += 1;
      return synced();
    },
    { following: false }
  );
  const older = testInfo.outputPath('older.tdf');
  writeFileSync(older, TDF_SOURCE);
  const before = new Date('2026-10-13T12:00:00Z');
  utimesSync(older, before, before);
  const input = page.locator('.tm-tom-status input[type="file"]');
  await input.setInputFiles(older);
  const dialog = page.getByRole('dialog', { name: 'Replace the site’s copy with older.tdf?' });
  await expect(dialog).toContainText('after older.tdf was last saved.');
  await dialog.getByRole('button', { name: 'Keep' }).click();
  expect(syncs).toBe(0);
  await input.setInputFiles(older);
  await dialog.getByRole('button', { name: 'Replace' }).click();
  await expect.poll(() => syncs).toBe(1);
});

test('a TOM upload goes up even when it lacks a result the site’s copy has', async ({ page }, testInfo) => {
  let syncs = 0;
  await tomConsole(
    page,
    () => {
      syncs += 1;
      return synced();
    },
    { following: false }
  );
  const reopened = testInfo.outputPath('reopened.tdf');
  writeFileSync(reopened, TDF_SOURCE.replace('<match outcome="1">', '<match outcome="0">'));
  await page.locator('.tm-tom-status input[type="file"]').setInputFiles(reopened);
  await expect.poll(() => syncs).toBe(1);
});

test('a TOM console gives up on a sync that hangs and sends the file again', async ({ page }) => {
  await page.clock.install();
  let syncs = 0;
  await tomConsole(page, () => (++syncs === 1 ? null : synced()));
  await expect.poll(() => syncs).toBe(1);
  await page.clock.fastForward(31_000);
  await expect(page.getByText('Could not send the .tdf: The site took too long to answer')).toBeVisible();
  await page.clock.fastForward(2_000);
  await expect(page.getByText('The site took too long to answer')).toBeHidden();
  expect(syncs).toBeGreaterThan(1);
});

test('a TOM console reads the file again for a refresh pressed while a sync is under way', async ({ page }) => {
  const bodies: string[] = [];
  let release = () => undefined as void;
  const held = new Promise<void>(resolve => {
    release = resolve;
  });
  await tomConsole(page, async body => {
    bodies.push(body);
    if (bodies.length === 2) {
      await held;
    }
    return synced();
  });
  const file = await tomFile(page);
  await expect(file.getByRole('button', { name: 'Refresh .tdf' })).toBeVisible();
  await page.evaluate(() => {
    const file = (window as unknown as { tdfFile: { text: string; modified: number } }).tdfFile;
    file.text = file.text.replace('Fixture Challenge', 'Saved Once');
    file.modified = 2;
  });
  await expect.poll(() => bodies.length).toBe(2);
  // TOM saves again within the same modified time, which only a refresh picks up.
  await page.evaluate(() => {
    const file = (window as unknown as { tdfFile: { text: string } }).tdfFile;
    file.text = file.text.replace('Saved Once', 'Saved Twice');
  });
  await file.getByRole('button', { name: 'Refresh .tdf' }).click();
  release();
  await expect.poll(() => bodies.length).toBe(3);
  expect(bodies[2]).toContain('Saved Twice');
});

test('a TOM console says when the file TOM saved does not parse', async ({ page }) => {
  await tomConsole(page, synced);
  await expect(saved(page)).toContainText('Saved by TOM');
  await page.evaluate(() => {
    const file = (window as unknown as { tdfFile: { text: string; modified: number } }).tdfFile;
    file.text = file.text.replace('outcome="1"', 'outcome="7"');
    file.modified = 2;
  });
  await expect(page.getByText('Could not parse the .tdf: Unknown match outcome "7"')).toBeVisible();
});

test('a TOM console never offers to pair a round, even with every result in', async ({ page }) => {
  const pending = openPending();
  await tomConsole(page, () => ({ status: 200, json: { ...tomManage(), pending, version: 5, revision: 'next' } }), {
    manage: { ...tomManage(), pending }
  });
  await expect(saved(page)).toContainText('Saved by TOM');
  await expect(page.getByRole('button', { name: /^Pair / })).toHaveCount(0);
});

test('a TOM console takes no results: its tables show what stands, and keep only time extensions', async ({ page }) => {
  const manage = { ...tomManage(), reports: agreeing(openPending()).slice(0, 1) };
  await tomConsole(page, syncAnswer(manage), { manage });
  await expect(saved(page)).toContainText('Saved by TOM');
  const matches = page.locator('.tm-matches');
  // A player's report shows, for staff to enter in TOM.
  await expect(matches.locator('.tm-result-label.is-reported')).toHaveCount(1);
  await expect(matches.locator('.tm-seat-link').first()).toBeVisible();
  await expect(page.getByRole('button', { name: /^Report .* as the winner$/ })).toHaveCount(0);
  await matches.locator('.tm-seat-link').first().click();
  await expect(page.getByRole('group', { name: 'Confirm result' })).toHaveCount(0);
  await expect(matches.getByRole('button', { name: /^(Clear|Accept|Record)$/ })).toHaveCount(0);
  const more = matches.getByRole('button', { name: /^More for table / }).first();
  await more.click();
  await expect(page.getByRole('button', { name: 'Time extension' })).toBeVisible();
  // Safari 18 sizes a popover fit-content, which the menu's grid with a max-height stretches to the window's height.
  const sized = await page
    .locator('.tm-menu-fixed')
    .evaluate(menu =>
      [...document.styleSheets]
        .flatMap(sheet => [...sheet.cssRules])
        .some(rule => rule instanceof CSSStyleRule && menu.matches(rule.selectorText) && rule.style.height === 'auto')
    );
  expect(sized).toBe(true);
  await expect(page.getByRole('button', { name: 'Double loss' })).toHaveCount(0);
});

test('a TOM console says when TOM last saved, how often once it has seen, and when TOM goes quiet', async ({
  page
}) => {
  await page.clock.install({ time: Date.parse('2026-10-15T20:30:00Z') });
  await tomConsole(page, synced);
  /** TOM saves now, and the head has read that save once it shows the save's time. */
  const saveRead = async () => {
    await tomSaves(page);
    const at = await page.evaluate(() => new Date().toLocaleTimeString('en', { timeStyle: 'short' }));
    await expect(saved(page)).toContainText(`Saved by TOM just now${at}`);
  };
  await saveRead();
  await expect(saved(page)).not.toContainText('TOM saves about every');
  for (let save = 0; save < 2; save += 1) {
    await page.clock.fastForward(5 * 60_000);
    await saveRead();
  }
  await expect(saved(page)).toContainText('TOM saves about every 5 min');
  await expect(saved(page)).not.toHaveClass(/is-late/);
  await page.clock.fastForward(11 * 60_000);
  await expect(saved(page)).toContainText('Saved by TOM 11 min ago');
  await expect(saved(page)).toContainText('TOM usually saves every 5 min');
  await expect(saved(page)).toHaveClass(/is-late/);
});

/** What the desktop app says of TOM on the computer: on or off, TOM open, being opened, or not opening; and TOM's file. */
interface DesktopTom {
  on: boolean;
  tom: 'open' | 'reopening' | 'failed';
  reason?: string;
  file: { name: string; source: number } | null;
  /** The text of TOM's file as the app last read it, and that read's time, which tom_read hands over. */
  text?: string;
  modified?: number;
  /** What the person answers when the app asks whether TOM's file is the event's. */
  confirm?: boolean;
}

/**
 * The desktop app with TOM: `state` answers tom_state, and each call is kept
 * on window. TOM takes every result, but those at the tables in `answers`,
 * which get that answer instead.
 */
const desktopTom = (page: Page, state: DesktopTom, answers: Record<number, object> = {}) =>
  page.addInitScript(
    ({ given, byTable }) => {
      const app = { ...given };
      const calls: [string, unknown][] = [];
      Object.assign(window, {
        __CM_TOM__: 3,
        __tom: { app, calls },
        __TAURI_INTERNALS__: {
          invoke: (
            command: string,
            args?: { since?: number; source?: number; entries?: { code: string; table: number }[] }
          ) => {
            calls.push([command, args]);
            app.on ||= command === 'tom_turn_on';
            const answers = new Map<string, unknown>([
              ['tom_state', { ...app }],
              [
                'tom_read',
                // The app's read never crosses files: one TOM has since left reads nothing.
                app.text && args?.since !== app.modified && args?.source === app.file?.source
                  ? { modified: app.modified, text: app.text }
                  : null
              ],
              ['tom_confirm_event', app.confirm === true]
            ]);
            const taken = args?.entries?.map(entry => ({
              result: 'accepted',
              ...byTable[entry.table],
              code: entry.code
            }));
            return Promise.resolve(answers.has(command) ? answers.get(command) : (taken ?? true));
          }
        }
      });
    },
    { given: state, byTable: answers }
  );

/** TOM's file for the event, as the app names it, with nothing read from it yet. */
const CUP = { name: 'Cup.tdf', source: 1 };

/** Changes what the desktop app says of TOM. */
const tomNow = (page: Page, change: Partial<DesktopTom>) =>
  page.evaluate(next => Object.assign((window as unknown as { __tom: { app: DesktopTom } }).__tom.app, next), change);

/** The arguments of each call the site made to one of the app's TOM commands. */
const tomCalls = (page: Page, command: string) =>
  page.evaluate(
    name =>
      (window as unknown as { __tom: { calls: [string, unknown][] } }).__tom.calls
        .filter(([called]) => called === name)
        .map(([, args]) => args),
    command
  );

/** The tables of the entries in each result the site sent TOM, in order. */
const sentTables = async (page: Page) =>
  ((await tomCalls(page, 'tom_submit')) as { entries: { table: number }[] }[]).map(call =>
    call.entries.map(entry => entry.table)
  );

const syncAnswer = (manage: object) => () => ({ status: 200, json: { ...manage, version: 5, revision: 'next' } });

test('in the desktop app with TOM off, the console keeps the browser’s .tdf controls, and once TOM is on players’ reports go in by themselves', async ({
  page
}) => {
  await desktopTom(page, { on: false, tom: 'reopening', file: null });
  const manage = { ...tomManage(), reports: agreeing(openPending()) };
  await tomConsole(page, () => null, { manage, following: false });
  // With TOM off, reports are for staff in TOM, as in a browser: nothing to write, and nothing to accept here.
  await expect(page.getByText('Upload .tdf', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Download / })).toHaveCount(0);
  await expect(page.locator('.tm-matches').getByRole('button', { name: /^Accept/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Use TOM on this computer' }).click();
  await expect(saved(page)).toHaveText('Reopening TOM2 results waiting');
  await expect(page.getByText('waiting for TOM')).toHaveCount(2);
  expect(await tomCalls(page, 'tom_submit')).toEqual([]);
  await tomNow(page, { tom: 'open' });
  // TOM is open with no event, or more than one: nothing can go in until this one is open.
  await expect(saved(page)).toHaveText('Open this event in TOM2 results waiting');
  // Nothing goes to TOM, and the rows say so, until TOM has this event's file.
  await page.waitForTimeout(2500);
  await expect(page.getByText('waiting for TOM')).toHaveCount(2);
  expect(await tomCalls(page, 'tom_submit')).toEqual([]);
  await tomNow(page, { file: CUP });
  await expect(saved(page)).toHaveText('Sending 2 results');
  await expect.poll(() => tomCalls(page, 'tom_submit')).toHaveLength(2);
  await expect(page.getByRole('button', { name: 'Download 2 results to .tdf' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Show TOM' }).click();
  await expect.poll(() => tomCalls(page, 'tom_show')).toHaveLength(1);
});

test('in the desktop app with TOM on, reports filed by players go into TOM: agreeing ones by themselves, a lone one on Accept', async ({
  page
}) => {
  await desktopTom(page, { on: true, tom: 'open', file: CUP });
  const event = { ...tomManage(), settings: { ...DEFAULT_SETTINGS, playerReporting: true }, version: 5 };
  await tomConsole(page, () => null, { manage: structuredClone(event), following: false });
  await expect(saved(page)).toHaveText('TOM has every result');
  // The report endpoint as the server runs it at a TOM event (functions/api/tournaments/[code]/report.ts): kept, never settled.
  await page.route(`**/api/tournaments/${CODE}/report`, route => {
    const body = route.request().postDataJSON() as { popId: string; result: PlayerResult; device: string };
    const open = reportableMatch(event.tournament, body.popId);
    const filed = typeof open === 'string' ? open : playerReport(open, body.popId, body.result, { at: 0, ...body });
    const reports = typeof filed === 'string' ? filed : fileReport(event.reports as PlayerReport[], filed);
    if (typeof reports === 'string') {
      return route.fulfill({ status: 409, json: { error: reports } });
    }
    Object.assign(event, { reports, version: event.version + 1 });
    return route.fulfill({ json: { view: event } });
  });
  await page.route(`**/api/tournaments/${CODE}/manage?since=*`, route =>
    Number(new URL(route.request().url()).searchParams.get('since')) < event.version
      ? route.fulfill({ json: event })
      : route.fulfill({ status: 204 })
  );
  const report = (popId: string, result: PlayerResult) =>
    page.evaluate(
      ({ code, body }) =>
        fetch(`/api/tournaments/${code}/report`, { method: 'POST', body: JSON.stringify(body) }).then(r => r.status),
      { code: CODE, body: { popId, result, device: `phone-${popId}` } }
    );
  const [agreed, lone] = openPending();
  expect(await report(agreed!.p1, 'win')).toBe(200);
  expect(await report(agreed!.p2!, 'loss')).toBe(200);
  await expect.poll(() => sentTables(page), { timeout: 10_000 }).toEqual([[agreed!.table]]);
  expect(await report(lone!.p1, 'win')).toBe(200);
  const accept = page.locator('.tm-matches').getByRole('button', { name: 'Accept', exact: true });
  await expect(accept).toHaveCount(1, { timeout: 10_000 });
  expect(await sentTables(page)).toEqual([[agreed!.table]]);
  await accept.click();
  await expect.poll(() => sentTables(page)).toEqual([[agreed!.table], [lone!.table]]);
  await expect(accept).toHaveCount(0);
});

/** The Mac app's side of the site's pages (native/src-tauri/src/mac_page.js), telling what it would tell the app. */
const MAC_PAGE_JS = readFileSync(new URL('../../native/src-tauri/src/mac_page.js', import.meta.url), 'utf8');
const macPage = (page: Page) =>
  page.addInitScript(
    `window.__told = []; (${MAC_PAGE_JS})((command, args) => window.__told.push(args ? [command, args] : command))`
  );
const told = (page: Page) => page.evaluate(() => (window as unknown as { __told: unknown[] }).__told);

test('in the Mac app, the page tells the app it has drawn only once its content is in, not its skeleton', async ({
  page
}) => {
  await mockApi(page);
  const held = deferred<void>();
  await page.route(`**/api/tournaments/${CODE}`, async route => {
    await held.promise;
    await route.fulfill({ json: VIEW });
  });
  await macPage(page);
  await page.goto(`/t/${CODE}`);
  await expect(page.locator('main.page .skeleton').first()).toBeVisible();
  const shown = async () => ((await told(page)) as unknown[]).filter(call => call === 'page_shown');
  await page.waitForTimeout(300);
  expect(await shown()).toEqual([]);
  held.resolve();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Fixture Challenge & Friends');
  await expect.poll(shown).toEqual(['page_shown']);
});

test('in the Mac app, a right click gets the system’s text menu on selected or typed text and no menu on a link or elsewhere', async ({
  page
}) => {
  await mockApi(page);
  await macPage(page);
  await page.addInitScript(() =>
    addEventListener('contextmenu', event => {
      (window as unknown as { __menu: boolean }).__menu = !event.defaultPrevented;
    })
  );
  await page.goto(`/t/${CODE}`);
  const menu = async (target: ReturnType<Page['locator']>) => {
    await target.click({ button: 'right' });
    return page.evaluate(() => (window as unknown as { __menu: boolean }).__menu);
  };
  const heading = page.getByRole('heading', { level: 1 });
  expect(await menu(heading)).toBe(false);
  expect(await menu(page.locator('.tm-matches').getByRole('button').first())).toBe(false);
  expect(await menu(page.getByRole('searchbox', { name: 'Find a player' }))).toBe(true);
  await heading.selectText();
  // A link gets none, whatever is selected: never Download Linked File.
  expect(await menu(page.getByRole('banner').getByRole('link', { name: 'Sign in' }))).toBe(false);
  // Nor does a click away from the selection, or a checkbox; the selection stays.
  await heading.selectText();
  expect(await menu(page.locator('.tm-matches').getByRole('button').first())).toBe(false);
  expect(await page.evaluate(() => getSelection()?.toString())).toBe(await heading.innerText());
  await page.evaluate(() =>
    document
      .querySelector('main')
      ?.prepend(Object.assign(document.createElement('input'), { type: 'checkbox', id: 'probe-box' }))
  );
  expect(await menu(page.locator('#probe-box'))).toBe(false);
  // A menu asked for from the keyboard goes by the selection as it stands,
  // even after a right press that asked for no menu.
  await page.evaluate(() =>
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 2, clientX: 2, clientY: 2 }))
  );
  await page.waitForTimeout(50);
  await heading.selectText();
  expect(
    await heading.evaluate(el => {
      el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      return (window as unknown as { __menu: boolean }).__menu;
    })
  ).toBe(true);
  await heading.selectText();
  const box = await heading.evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const rect = range.getBoundingClientRect();
    return { x: rect.left + 4, y: rect.top + rect.height / 2 };
  });
  await page.mouse.click(box.x, box.y, { button: 'right' });
  expect(await page.evaluate(() => (window as unknown as { __menu: boolean }).__menu)).toBe(true);
});

test('in the Mac app, Edit > Find goes to the page’s own search', async ({ page }) => {
  await mockApi(page);
  await macPage(page);
  await page.goto(`/t/${CODE}`);
  const search = page.getByRole('searchbox', { name: 'Find a player' });
  await search.fill('lamarr');
  await page.getByRole('heading', { level: 1 }).click();
  // The page has said it shows a search, so Find is not dimmed.
  await expect
    .poll(async () =>
      ((await told(page)) as unknown[]).filter(call => Array.isArray(call) && call[0] === 'page_find').at(-1)
    )
    .toEqual(['page_find', { has: true, tom: false }]);
  // Back from the back-forward cache, the page tells it again.
  const finds = async () =>
    ((await told(page)) as unknown[]).filter(call => Array.isArray(call) && call[0] === 'page_find');
  const before = (await finds()).length;
  await page.evaluate(() => dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await expect.poll(async () => (await finds()).length).toBe(before + 1);
  await page.evaluate(() => dispatchEvent(new Event('cm-app-find')));
  await expect(search).toBeFocused();
  expect(
    await search.evaluate(input => [
      (input as HTMLInputElement).selectionStart,
      (input as HTMLInputElement).selectionEnd
    ])
  ).toEqual([0, 6]);
});

test('in the Mac app, a TOM-run console with TOM on tells the app it shows the TOM head, for Write results to .tdf', async ({
  page
}) => {
  await desktopTom(page, { on: true, tom: 'open', file: CUP });
  await macPage(page);
  await tomConsole(page, () => null, { following: false });
  await expect(saved(page)).toHaveText('TOM has every result');
  await expect
    .poll(async () =>
      ((await told(page)) as unknown[]).filter(call => Array.isArray(call) && call[0] === 'page_find').at(-1)
    )
    .toEqual(['page_find', expect.objectContaining({ tom: true })]);
});

test('in the Mac app, signing out drops what the Mac kept for the account, keeps what it sent to TOM, and tells the app', async ({
  page
}) => {
  await mockApi(page);
  await page.route('**/api/auth/logout', route => route.fulfill({ status: 204 }));
  await macPage(page);
  await page.goto(`/t/${CODE}`);
  const dropped = [
    `cm-tom-event:${CODE}`,
    `cm-tom-accepted:${CODE}`,
    'cm-event-setup:me:new:x',
    `cm-decklist:${CODE}`,
    `cm-tournament-me:${CODE}`,
    `cm-tournament-watching:${CODE}`
  ];
  const kept = [
    `cm-tom-sent:${CODE}`,
    `cm-tom-held:${CODE}`,
    `cm-tdf-write:${CODE}`,
    'cm-device',
    `cm-tournament-follow:${CODE}`,
    'cm-screen-view',
    `cm-event-copy:${CODE}`
  ];
  const left = () =>
    page.evaluate(keys => keys.filter(key => localStorage.getItem(key) !== null), [...dropped, ...kept]);
  await page.evaluate(keys => keys.forEach(key => localStorage.setItem(key, '1')), [...dropped, ...kept]);
  await page.evaluate(() => fetch('/api/me'));
  expect(await left()).toEqual([...dropped, ...kept]);
  await page.evaluate(() => sessionStorage.setItem('cm:scroll-positions', '[["/host/ABCDEF?tab=players",640]]'));
  await page.evaluate(() => fetch('/api/auth/logout', { method: 'POST' }));
  expect(await left()).toEqual(kept);
  expect(await page.evaluate(() => sessionStorage.getItem('cm:scroll-positions'))).toBeNull();
  expect(await told(page)).toContain('page_signed_out');
});

test('in the Mac app, the last organizer’s scroll positions don’t come back one link after signing out', async ({
  page
}) => {
  await mockApi(page);
  await page.route('**/api/auth/logout', route => route.fulfill({ status: 204 }));
  // The page holds the last organizer's scroll positions from the start, and writes them again as it goes.
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('probe-seeded')) {
      sessionStorage.setItem('probe-seeded', '1');
      sessionStorage.setItem('cm:scroll-positions', '[["/host/OLDOLD?tab=players",640]]');
    }
  });
  await macPage(page);
  await page.goto(`/t/${CODE}`);
  await page.evaluate(() => fetch('/api/auth/logout', { method: 'POST' }));
  // The app opens the site afresh; one link later, none of them has come back.
  await page.reload();
  await page.getByRole('tab', { name: 'Standings' }).click();
  await expect(page).toHaveURL(/tab=standings/);
  expect(await page.evaluate(() => sessionStorage.getItem('cm:scroll-positions') ?? '')).not.toContain('OLDOLD');
});

test('in the Mac app, the page tells the app where the site moved, tab included, to open there next time', async ({
  page
}) => {
  await mockApi(page);
  await macPage(page);
  await page.goto(`/t/${CODE}`);
  await page.getByRole('tab', { name: 'Standings' }).click();
  await expect(page).toHaveURL(/tab=standings/);
  await expect
    .poll(async () => ((await told(page)) as unknown[]).filter(call => Array.isArray(call)).at(-1))
    .toEqual(['page_address', { url: page.url() }]);
});

/** The Mac app's title strip, as the app adds it to the site's pages (native/src-tauri/src/mac_title_strip.rs). */
const STRIP_CSS = readFileSync(new URL('../../native/src-tauri/src/mac_title_strip.css', import.meta.url), 'utf8');
const STRIP_JS = readFileSync(new URL('../../native/src-tauri/src/mac_title_strip.js', import.meta.url), 'utf8');

/**
 * The Mac app's head bar at `width`: whether anything of the page's sits
 * where the window draws its buttons (86 by 38 at the top left), whether a
 * press on each empty stretch of the bar moves the window, and whether one
 * on a control does, with the strip's own page script.
 */
async function stripAt(page: Page, width: number) {
  await page.setViewportSize({ width, height: 700 });
  await page.evaluate(`window.__strip = (${STRIP_JS})(38, () => Promise.resolve())`);
  return page.evaluate(() => {
    type Strip = { onStrip: (press: { target: Element | null; clientY: number }) => boolean };
    const strip = (window as unknown as { __strip: Strip }).__strip;
    const content = (element: Element) =>
      element.matches('img, svg, canvas, video, iframe, picture, a, button, input, select, textarea, label, [role]') ||
      element.closest('svg') !== null ||
      [...element.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.textContent?.trim());
    let clear = true;
    for (let x = 1; x < 86; x += 5) {
      for (let y = 1; y < 38; y += 5) {
        const element = document.elementFromPoint(x, y);
        clear &&= !element || !content(element);
      }
    }
    const bar = document.querySelector('.site-head')!.getBoundingClientRect();
    const controls = [...document.querySelectorAll('.site-head :is(a, button)')]
      .map(control => control.getBoundingClientRect())
      .filter(rect => rect.width > 0);
    const pressAt = (x: number, y: number) => strip.onStrip({ target: document.elementFromPoint(x, y), clientY: y });
    const empty: boolean[] = [];
    for (let x = 90; x < bar.width - 2; x += 12) {
      if (!controls.some(rect => x > rect.left - 12 && x < rect.right + 12)) {
        empty.push(pressAt(x, 3), pressAt(x, bar.height / 2));
      }
    }
    const control = controls.at(-1)!;
    return {
      clear,
      empty: empty.length > 0 && empty.every(Boolean),
      control: pressAt(control.left + control.width / 2, control.top + control.height / 2)
    };
  });
}

test('in the Mac app, the strip moves the window through anything laid over it, a card held up included', async ({
  page
}) => {
  await mockApi(page);
  await page.goto(`/t/${CODE}`);
  await page.addStyleTag({ content: STRIP_CSS });
  await page.evaluate(`window.__strip = (${STRIP_JS})(38, () => Promise.resolve())`);
  // A card held up over the page, as an open list's peek is.
  await page.evaluate(() =>
    document.body.append(Object.assign(document.createElement('div'), { className: 'tm-peek', role: 'dialog' }))
  );
  await expect(page.locator('.tm-peek')).toBeVisible();
  const pressAt = (y: number) =>
    page.evaluate(y => {
      type Strip = { onStrip: (press: { target: Element | null; clientY: number }) => boolean };
      return (window as unknown as { __strip: Strip }).__strip.onStrip({
        target: document.elementFromPoint(300, y),
        clientY: y
      });
    }, y);
  expect(await pressAt(19)).toBe(true);
  expect(await pressAt(200)).toBe(false);
});

test('in the Mac app, the strip leaves the window’s buttons their room, a focused skip link included, and the bar’s empty space moves the window', async ({
  page
}) => {
  await mockApi(page);
  await page.goto(`/t/${CODE}`);
  await expect(page.locator('.site-head-signin')).toBeVisible();
  const signedOut = page.url();
  await tomConsole(page, synced);
  await expect(page.locator('.tm-acct-button')).toBeVisible();
  for (const url of [signedOut, page.url()]) {
    await page.goto(url);
    await expect(page.locator('.site-head :is(.site-head-signin, .tm-acct-button)')).toBeVisible();
    // The site's own head puts its name where the window's buttons go.
    expect((await stripAt(page, 1024)).clear).toBe(false);
    await page.addStyleTag({ content: STRIP_CSS });
    for (const width of [390, 1024]) {
      expect(await stripAt(page, width)).toEqual({ clear: true, empty: true, control: false });
    }
    // A skip link focused as the page loads, and shown, stays clear of the buttons too.
    await page.locator('.skip-link').focus();
    await expect(page.locator('.skip-link')).toBeInViewport();
    expect((await stripAt(page, 390)).clear).toBe(true);
  }
});

test('in the desktop app with TOM on, the console keeps reading the event while TOM in front hides it', async ({
  page
}) => {
  await desktopTom(page, { on: true, tom: 'open', file: CUP });
  await tomConsole(page, () => null, { following: false });
  await expect(saved(page)).toHaveText('TOM has every result');
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const reads: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === `/api/tournaments/${CODE}/manage`) {
      reads.push(request.url());
    }
  });
  await page.waitForTimeout(11_000);
  expect(reads.length).toBeGreaterThan(0);
});

test('in the desktop app with TOM on, an ended event’s console reads nothing while TOM in front hides it', async ({
  page
}) => {
  const manage = tomManage();
  await desktopTom(page, { on: true, tom: 'open', file: CUP });
  await tomConsole(page, () => null, {
    manage: { ...manage, settings: { ...manage.settings, finished: true } },
    following: false
  });
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const reads: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === `/api/tournaments/${CODE}/manage`) {
      reads.push(request.url());
    }
  });
  await page.waitForTimeout(11_000);
  expect(reads).toEqual([]);
});

test('in the desktop app, results go to TOM one at a time, and one TOM is not ready for waits without holding up the rest', async ({
  page
}) => {
  await page.clock.install();
  const [first, second] = openPending();
  const reason = `Round ${first!.round} table ${first!.table} in TOM has different players than the site.`;
  await desktopTom(page, { on: true, tom: 'open', file: CUP }, { [first!.table]: { result: 'not_ready', reason } });
  await tomConsole(page, () => null, {
    manage: { ...tomManage(), reports: agreeing([first!, second!]) },
    following: false
  });
  await expect.poll(() => sentTables(page)).toEqual([[first!.table], [second!.table]]);
  await expect(page.getByText('going into TOM').first()).toHaveAttribute('title', reason);
  await page.clock.fastForward(11_000);
  await expect.poll(() => sentTables(page)).toEqual([[first!.table], [second!.table], [first!.table]]);
});

test('in the desktop app with TOM on, TOM’s saves come in by themselves, and only this event’s', async ({ page }) => {
  const other = TDF_SOURCE.replace(/<name>[^<]*<\/name>/, '<name>Another Cup</name>');
  await desktopTom(page, {
    on: true,
    tom: 'open',
    file: { name: 'Cup.tdf', source: 1 },
    text: TDF_SOURCE,
    modified: 1
  });
  const synced: string[] = [];
  await tomConsole(
    page,
    body => {
      synced.push(body);
      return syncAnswer(tomManage())();
    },
    { following: false }
  );
  await expect.poll(() => synced.length).toBe(1);
  await page.getByRole('tab', { name: 'Settings', exact: true }).first().click();
  await expect(page.locator('.tm-file-line')).toHaveText('Following · Cup.tdf · as TOM saves it');
  await tomNow(page, { file: { name: 'Other.tdf', source: 2 }, text: other, modified: 2 });
  await expect(page.getByText('TOM has Another Cup open, not this event')).toBeVisible();
  await expect(saved(page)).toContainText('Open this event in TOM');
  expect(synced).toHaveLength(1);
  // The refusal stays up while TOM keeps the other event open, the file checked again on each look,
  await page.waitForTimeout(4500);
  await expect(page.getByText('TOM has Another Cup open, not this event')).toBeVisible();
  expect(synced).toHaveLength(1);
  // until TOM closes: the app still names the file TOM last had, but TOM has no event open now.
  await tomNow(page, { tom: 'reopening' });
  await expect(page.getByText('TOM has Another Cup open, not this event')).toHaveCount(0);
  // Once TOM's file has this event's name again, the next save of it is taken.
  await tomNow(page, { tom: 'open', text: TDF_SOURCE, modified: 3 });
  await expect.poll(() => synced.length).toBe(2);
  await expect(page.getByText('TOM has Another Cup open, not this event')).toHaveCount(0);
  // TOM closes its event and stays open: there is no file to follow, and nothing wrong with it.
  await tomNow(page, { file: null });
  await expect(page.locator('.tm-file-line')).toHaveText('Not linked');
  await expect(page.getByText('TOM has Another Cup open, not this event')).toHaveCount(0);
});

test('in the desktop app, nothing goes to TOM while following its file is paused', async ({ page }) => {
  await desktopTom(page, {
    on: true,
    tom: 'reopening',
    file: { name: 'Cup.tdf', source: 1 },
    text: TDF_SOURCE,
    modified: 1
  });
  // The site's copy has a result TOM's file lacks, so the file reads as older and following pauses.
  const newer = structuredClone(tdf);
  newer.pods[0]!.rounds.at(-1)!.matches.find(m => m.table === openPending()[0]!.table)!.outcome = 'p1';
  const manage = { ...tomManage(), tournament: newer, reports: agreeing(openPending().slice(1)) };
  await tomConsole(page, syncAnswer(manage), { manage, following: false });
  const reconnect = page.getByRole('button', { name: 'Reconnect Cup.tdf' });
  await expect(reconnect).toBeVisible();
  await tomNow(page, { tom: 'open' });
  // Paused, nothing is sending: the head and the row say the result waits.
  await page.waitForTimeout(2500);
  await expect(saved(page)).toHaveText('1 result waiting');
  await expect(page.getByText('waiting for TOM')).toHaveCount(1);
  expect(await tomCalls(page, 'tom_submit')).toEqual([]);
  await reconnect.click();
  await page.getByRole('button', { name: 'Replace' }).click();
  await expect.poll(() => tomCalls(page, 'tom_submit')).toHaveLength(1);
});

test('in the desktop app, a backup of the same event that TOM opens is not taken over the site’s newer copy', async ({
  page
}) => {
  await desktopTom(page, {
    on: true,
    tom: 'open',
    file: { name: 'Cup.tdf', source: 1 },
    text: TDF_SOURCE,
    modified: 1
  });
  // TOM saves a result after this file, which the site takes.
  const newer = structuredClone(tdf);
  newer.pods[0]!.rounds.at(-1)!.matches.find(m => m.table === openPending()[0]!.table)!.outcome = 'p1';
  const synced: string[] = [];
  await tomConsole(
    page,
    body => {
      synced.push(body);
      return syncAnswer({ ...tomManage(), tournament: newer })();
    },
    { following: false }
  );
  await expect.poll(() => synced.length).toBe(1);
  await tomNow(page, { file: { name: 'Cup_r2-begin.tdf', source: 2 }, modified: 2 });
  await expect(page.getByRole('button', { name: 'Reconnect Cup_r2-begin.tdf' })).toBeVisible();
  expect(synced).toHaveLength(1);
});

test('in the desktop app, an event without a sanction ID takes TOM’s file only once the organizer says it is the event’s, and a Cancel asks again on the next file', async ({
  page
}) => {
  const unsanctioned = structuredClone(tdf);
  unsanctioned.info.sanctionId = '';
  const manage = { ...tomManage(), tournament: unsanctioned, reports: agreeing(openPending().slice(0, 1)) };
  // TOM's file first names the event a little differently, so the names don't match yet.
  await desktopTom(page, {
    on: true,
    tom: 'open',
    file: { name: 'Cup.tdf', source: 1 },
    text: TDF_SOURCE.replace('Challenge &amp; Friends', 'Challenge and Friends'),
    modified: 1
  });
  const synced: string[] = [];
  await tomConsole(
    page,
    body => {
      synced.push(body);
      return syncAnswer(manage)();
    },
    { manage, following: false }
  );
  await expect(page.getByText('TOM has Fixture Challenge and Friends open, not this event')).toBeVisible();
  expect(await tomCalls(page, 'tom_confirm_event')).toEqual([]);
  // The name fixed in TOM and saved: now the organizer is asked, once. Cancel is not now, not another event.
  await tomNow(page, { text: TDF_SOURCE, modified: 2 });
  await expect.poll(() => tomCalls(page, 'tom_confirm_event')).toEqual([{ source: 1 }]);
  await expect(page.getByText(/open, not this event/)).toHaveCount(0);
  await tomNow(page, { modified: 3 });
  await page.waitForTimeout(2500);
  expect(synced).toEqual([]);
  // The app names the file itself; the site only says which of TOM's files it asks about.
  expect(await tomCalls(page, 'tom_confirm_event')).toEqual([{ source: 1 }]);
  expect(await tomCalls(page, 'tom_submit')).toEqual([]);
  await tomNow(page, { confirm: true, file: { name: 'Cup.tdf', source: 2 } });
  await expect.poll(() => synced.length).toBe(1);
  await expect
    .poll(() => tomCalls(page, 'tom_submit'))
    .toEqual([expect.objectContaining({ tournamentId: '26-09-000456' })]);
});

test('in the desktop app, a Cancel on TOM’s file leaves the head waiting on it, never saying TOM has every result', async ({
  page
}) => {
  const unsanctioned = structuredClone(tdf);
  unsanctioned.info.sanctionId = '';
  const manage = { ...tomManage(), tournament: unsanctioned, reports: [] };
  await desktopTom(page, {
    on: true,
    tom: 'open',
    file: { name: 'Cup.tdf', source: 1 },
    text: TDF_SOURCE,
    modified: 2
  });
  const synced: string[] = [];
  await tomConsole(
    page,
    body => {
      synced.push(body);
      return syncAnswer(manage)();
    },
    { manage, following: false }
  );
  await expect.poll(() => tomCalls(page, 'tom_confirm_event')).toEqual([{ source: 1 }]);
  await tomNow(page, { modified: 3 });
  await page.waitForTimeout(3000);
  expect(synced).toEqual([]);
  await expect(saved(page)).toContainText('Open this event in TOM');
  await expect(saved(page)).not.toContainText('TOM has every result');
  // Asked once for the file, not on every look.
  expect(await tomCalls(page, 'tom_confirm_event')).toEqual([{ source: 1 }]);
  // TOM opening the file again asks again.
  await tomNow(page, { confirm: true, file: { name: 'Cup.tdf', source: 2 }, modified: 4 });
  await expect.poll(() => synced.length).toBe(1);
  await expect(saved(page)).not.toContainText('Open this event in TOM');
});

test('in the desktop app, a binding to a file without a sanction ID holds for that file alone', async ({ page }) => {
  const unsanctioned = structuredClone(tdf);
  unsanctioned.info.sanctionId = '';
  const manage = { ...tomManage(), tournament: unsanctioned, reports: agreeing(openPending().slice(0, 1)) };
  const fileless = TDF_SOURCE.replace(/<id>[^<]*<\/id>/, '<id></id>');
  await desktopTom(page, {
    on: true,
    tom: 'open',
    file: { name: 'Friday League.tdf', source: 1 },
    text: fileless,
    modified: 1,
    confirm: true
  });
  await tomConsole(page, syncAnswer(manage), { manage, following: false });
  await expect.poll(() => tomCalls(page, 'tom_confirm_event')).toEqual([{ source: 1 }]);
  // Its sends name that file, so the app refuses them once TOM has opened another; so does Start Round.
  await expect.poll(() => tomCalls(page, 'tom_submit')).toEqual([expect.objectContaining({ source: 1 })]);
  await page.route(`**/api/tournaments/${CODE}/commands`, route => route.fulfill({ json: manage }));
  await page.getByRole('button', { name: 'Start clock' }).first().click();
  await expect.poll(() => tomCalls(page, 'tom_start_round')).toEqual([expect.objectContaining({ source: 1 })]);
  // Another file with the same name and no ID: asked again, never taken unasked.
  await tomNow(page, { file: { name: 'Friday League (old).tdf', source: 2 } });
  await expect.poll(() => tomCalls(page, 'tom_confirm_event')).toEqual([{ source: 1 }, { source: 2 }]);
});

test('in the desktop app, the head calls the app again only when something changes', async ({ page }) => {
  await desktopTom(page, { on: true, tom: 'open', file: CUP });
  await tomConsole(page, () => null, { manage: tomManage(), following: false });
  await expect(saved(page)).toHaveText('TOM has every result');
  await page.waitForTimeout(5000);
  // Each look answers the same state: the badge is set once, not on every look.
  expect(await tomCalls(page, 'tom_badge')).toEqual([{ count: 0 }]);
});

test('in the desktop app, a result whose match TOM holds otherwise is never typed over, even after a reload, and needs the organizer in TOM', async ({
  page
}) => {
  await page.clock.install();
  const [first, second] = openPending();
  const otherwise = { result: 'not_ready', reason: 'TOM has it otherwise.' };
  // TOM 1.86 writes a double loss as 10, as older TOM wrote 6.
  await desktopTom(
    page,
    { on: true, tom: 'open', file: CUP },
    { [first!.table]: { ...otherwise, held: 2 }, [second!.table]: { ...otherwise, held: 10 } }
  );
  await tomConsole(page, () => null, {
    manage: { ...tomManage(), reports: agreeing(openPending()) },
    following: false
  });
  await expect(page.getByText('TOM has 0–1, fix it in TOM')).toBeVisible();
  await expect(page.getByText('TOM has Double loss, fix it in TOM')).toBeVisible();
  await expect(saved(page)).toHaveText('2 need you in TOM');
  await expect.poll(() => tomCalls(page, 'tom_badge')).toContainEqual({ count: 2 });
  await page.clock.fastForward(30_000);
  await expect(saved(page)).toHaveText('2 need you in TOM');
  expect(await sentTables(page)).toHaveLength(2);
  await page.reload();
  await expect(page.getByText('TOM has 0–1, fix it in TOM')).toBeVisible();
  await page.clock.fastForward(30_000);
  expect(await tomCalls(page, 'tom_submit')).toEqual([]);
});

test('in the desktop app, a result TOM saved otherwise before it got there still needs the organizer in TOM', async ({
  page
}) => {
  const [first] = openPending();
  const saved0 = structuredClone(tdf);
  const pod = saved0.pods[0]!;
  const round = pod.rounds.at(-1)!;
  const match = round.matches.find(m => m.table === first!.table)!;
  match.outcome = 'p2';
  const key = `${categoryCode(pod.category)}:${round.number}:${match.table}:${match.p1}:${match.p2}`;
  await page.addInitScript(
    ([store, value]) => localStorage.setItem(store!, value!),
    [
      `cm-tom-held:${CODE}`,
      JSON.stringify({ [key]: { sent: 'p1', row: `${pod.category}:${round.number}:${match.table}` } })
    ]
  );
  await desktopTom(page, { on: true, tom: 'open', file: CUP });
  await tomConsole(page, () => null, { manage: { ...tomManage(), tournament: saved0 }, following: false });
  await expect(page.getByText('1–0 here, check it in TOM')).toBeVisible();
  await expect(saved(page)).toHaveText('1 needs you in TOM');
});

test('in the desktop app, a result cleared on the site leaves no hold behind when TOM later saves another', async ({
  page
}) => {
  const [first] = openPending();
  const later = structuredClone(tdf);
  const pod = later.pods[0]!;
  const round = pod.rounds.at(-1)!;
  const match = round.matches.find(m => m.table === first!.table)!;
  match.outcome = 'p2';
  const key = `${categoryCode(pod.category)}:${round.number}:${match.table}:${match.p1}:${match.p2}`;
  // The site had 1–0 there for TOM, once.
  await page.addInitScript(
    ([store, value]) => {
      if (!sessionStorage.getItem('seeded')) {
        localStorage.setItem(store!, value!);
        sessionStorage.setItem('seeded', '1');
      }
    },
    [
      `cm-tom-held:${CODE}`,
      JSON.stringify({ [key]: { sent: 'p1', row: `${pod.category}:${round.number}:${match.table}` } })
    ]
  );
  await desktopTom(page, { on: true, tom: 'open', file: CUP });
  // The organizer cleared it, with TOM's match still open.
  const manage = tomManage();
  await tomConsole(page, () => null, { manage, following: false });
  await expect(saved(page)).toHaveText('TOM has every result');
  // TOM later saves another result there.
  Object.assign(manage, { tournament: later });
  await page.reload();
  await expect(saved(page)).toHaveText('TOM has every result');
  await expect(page.getByText('1–0 here, check it in TOM')).toHaveCount(0);
});

test('in the desktop app, once TOM won’t open its results can be written to a .tdf, and TOM tried again', async ({
  page
}) => {
  await desktopTom(page, { on: true, tom: 'failed', reason: 'TOM closed each time it was opened.', file: null });
  await tomConsole(page, () => null, {
    manage: { ...tomManage(), reports: agreeing(openPending()) },
    following: false
  });
  await expect(saved(page)).toHaveText('TOM didn’t open2 results waiting');
  await expect(saved(page)).toHaveClass(/is-late/);
  await expect(saved(page)).toHaveAttribute('title', 'TOM closed each time it was opened.');
  await expect.poll(() => tomCalls(page, 'tom_badge')).toContainEqual({ count: 2 });
  await expect(page.getByRole('button', { name: 'Show TOM' })).toHaveCount(0);
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Write 2 to .tdf' }).click();
  expect((await download).suggestedFilename()).toMatch(/\.tdf$/);
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect.poll(() => tomCalls(page, 'tom_retry')).toHaveLength(1);
  expect(await tomCalls(page, 'tom_submit')).toEqual([]);
});

test('a TOM console writes results into the file only once TOM is closed, and holds them until TOM saves them', async ({
  page
}) => {
  const pending = openPending();
  let answer = { ...tomManage(), pending, version: 5, revision: 'next' };
  const bodies: string[] = [];
  await tomConsole(
    page,
    body => {
      bodies.push(body);
      return { status: 200, json: answer };
    },
    { manage: { ...tomManage(), pending } }
  );
  const write = page.getByRole('button', { name: 'Write 2 results to .tdf' });
  await write.click();
  const ask = page.getByRole('group', { name: 'Write results to the .tdf' });
  await expect(ask).toContainText('Close the event in TOM first, then reopen the .tdf in TOM once it’s written.');
  await page.keyboard.press('Escape');
  await expect(ask).toHaveCount(0);
  await expect(write).toBeFocused();
  await write.click();
  await ask.getByRole('button', { name: 'TOM is closed, write' }).click();
  await expect(saved(page)).toContainText('Results written · reopen the .tdf in TOM');
  const text = await page.evaluate(() => (window as unknown as { tdfFile: { text: string } }).tdfFile.text);
  const [, second] = parseTdf(text).pods[0]!.rounds;
  expect(second?.matches.every(m => m.outcome !== 'pending')).toBe(true);
  // The written file is not a save of TOM's: reading it again sends nothing, so the results stay pending.
  const sent = bodies.length;
  await (await tomFile(page)).getByRole('button', { name: 'Refresh .tdf' }).click();
  await page.getByRole('tab', { name: 'Pairings' }).click();
  expect(bodies.length).toBe(sent);
  // Writing again before TOM has saved sends nothing either: the file is still this page's own write.
  const modified = () => page.evaluate(() => (window as unknown as { tdfFile: { modified: number } }).tdfFile.modified);
  const before = await modified();
  await write.click();
  await ask.getByRole('button', { name: 'TOM is closed, write' }).click();
  await expect(write).toBeFocused();
  await expect.poll(modified).toBeGreaterThan(before);
  expect(bodies.length).toBe(sent);
  // TOM opens the file again and saves it, results and all.
  answer = { ...tomManage(), pending: [], version: 6, revision: 'saved' };
  await tomSaves(page);
  await expect.poll(() => bodies.length).toBe(sent + 1);
  await expect(saved(page)).not.toContainText('Results written');
  await expect(write).toHaveCount(0);
});

test('a TOM console remembers its write across a reload, and sends it up only once TOM has saved', async ({ page }) => {
  const pending = openPending();
  const bodies: string[] = [];
  await tomConsole(
    page,
    body => {
      bodies.push(body);
      return { status: 200, json: { ...tomManage(), pending, version: 5, revision: 'next' } };
    },
    { manage: { ...tomManage(), pending } }
  );
  const original = await page.evaluate(() => (window as unknown as { tdfFile: { text: string } }).tdfFile.text);
  await page.getByRole('button', { name: 'Write 2 results to .tdf' }).click();
  await page.getByRole('button', { name: 'TOM is closed, write' }).click();
  await expect(saved(page)).toContainText('Results written · reopen the .tdf in TOM');
  const sent = bodies.length;
  await page.reload();
  // The page could not keep the file's handle, so the organizer links it again.
  await page.getByRole('button', { name: 'Link .tdf file' }).click();
  await expect(saved(page)).toContainText('Results written · reopen the .tdf in TOM');
  expect(bodies.length).toBe(sent);
  await tomSaves(page, original);
  await expect(saved(page)).toContainText('TOM saved over the written results');
});

test('a TOM console says when TOM, left open, saved over the results written into its file', async ({ page }) => {
  const pending = openPending();
  await tomConsole(page, () => ({ status: 200, json: { ...tomManage(), pending, version: 5, revision: 'next' } }), {
    manage: { ...tomManage(), pending }
  });
  const original = await page.evaluate(() => (window as unknown as { tdfFile: { text: string } }).tdfFile.text);
  await page.getByRole('button', { name: 'Write 2 results to .tdf' }).click();
  await page.getByRole('button', { name: 'TOM is closed, write' }).click();
  await expect(saved(page)).toContainText('Results written · reopen the .tdf in TOM');
  await tomSaves(page, original);
  await expect(saved(page)).toContainText('TOM saved over the written results');
  await expect(page.getByRole('button', { name: 'Write 2 results to .tdf' })).toBeVisible();
});

/** VIEW with its latest round's clock running from `at`, ten minutes on it. */
function runningView(at: number): TournamentView {
  const pod = VIEW.tournament.pods[0]!;
  const round = { ...pod.rounds.at(-1)!, startTime: '10/03/2026 15:00:00', clockStartedAt: at, timeLeft: 600 };
  return {
    ...VIEW,
    tournament: { ...VIEW.tournament, pods: [{ ...pod, rounds: [...pod.rounds.slice(0, -1), round] }] }
  };
}

for (const suffix of ['', '?screen=1']) {
  test(`live data discloses failed checks and Retry recovers ${suffix || 'public page'}`, async ({ page }) => {
    await mockApi(page, suffix ? runningView(Date.now()) : VIEW);
    await page.clock.install();
    await page.goto(`/t/${CODE}${suffix}`);
    await expect(page.locator(suffix ? '.tm-screen' : '.tm-public')).toBeVisible();
    await page.route(`**/api/tournaments/${CODE}?since=*`, route => route.abort());
    await page.clock.fastForward(11_000);
    await expect(page.locator('.tm-live-data')).toHaveCount(0);
    await page.clock.fastForward(30_000);
    await expect(page.getByText('Connection unavailable', { exact: true })).toBeVisible();
    await expect(page.getByText('Last checked', { exact: false })).toBeVisible();
    await page.route(`**/api/tournaments/${CODE}?since=*`, route => route.fulfill({ status: 204 }));
    if (suffix) {
      // The clock stops, and says where the room cannot miss it that it has.
      await expect(page.locator('.tm-screen-big-clock p')).toContainText('Not updated since');
      await expect(page.locator('.tm-screen-clock')).toHaveClass(/is-stale/);
      // The room sees no Retry; whoever is at the laptop finds it with the other controls.
      await expect(page.locator('.tm-live-data button')).toHaveCount(0);
      await page.mouse.move(400, 400);
    }
    await page.getByRole('button', { name: suffix ? 'Try again' : 'Retry', exact: true }).click();
    await expect(page.locator('.tm-live-data')).toHaveCount(0);
  });
}

test('a reload with no signal shows the last copy this device saw, marked as behind, until the event answers @mobile', async ({
  page
}) => {
  await mockApi(page);
  await page.goto(`/t/${CODE}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Fixture Challenge & Friends');
  const offline = (route: Route) => route.abort('internetdisconnected');
  await page.route(`**/api/tournaments/${CODE}*`, offline);
  await page.route(`**/${CODE}.json*`, offline);
  await page.reload();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Fixture Challenge & Friends');
  await expect(page.locator('.tm-matches tbody tr:not(.tm-group-row)')).toHaveCount(4);
  await expect(page.getByText('Connection unavailable', { exact: true })).toBeVisible();
  await page.unroute(`**/api/tournaments/${CODE}*`, offline);
  await page.unroute(`**/${CODE}.json*`, offline);
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.locator('.tm-live-data')).toHaveCount(0);
});

test('a stream overlay never tells the audience its connection dropped: its clock stops and goes quiet', async ({
  page
}) => {
  const now = Date.UTC(2026, 9, 3, 16);
  await page.clock.install({ time: now });
  await mockApi(page, runningView(now));
  const open = VIEW.tournament.pods[0]!.rounds.at(-1)!.matches.find(m => m.p2 && m.outcome === 'pending');
  await page.goto(`/t/${CODE}?stream=table&table=${open?.table ?? 1}`);
  const clock = page.locator('.tm-stream-clock');
  await expect(clock).toHaveText(/^(10:00|9:5\d)$/);
  await page.route(`**/api/tournaments/${CODE}?since=*`, route => route.abort());
  await page.clock.fastForward(41_000);
  await expect(page.locator('.tm-stream-bar')).toHaveClass(/is-stale/);
  await expect(clock).toHaveClass(/is-stale/);
  const stopped = await clock.textContent();
  await page.clock.fastForward(5_000);
  await expect(clock).toHaveText(stopped ?? '');
  await expect(page.locator('.tm-live-data')).toHaveCount(0);
  await expect(page.getByRole('button')).toHaveCount(0);
  await page.route(`**/api/tournaments/${CODE}?since=*`, route => route.fulfill({ status: 204 }));
  await page.clock.fastForward(300_000);
  await expect(page.locator('.tm-stream-bar')).not.toHaveClass(/is-stale/);
  await expect(clock).not.toHaveText(stopped ?? '');
});

function largeDisplayView(): TournamentView {
  const players = Array.from({ length: 64 }, (_, i) => ({
    ...VIEW.tournament.players[0]!,
    id: `player-${i}`,
    firstName: `Player ${String(i).padStart(2, '0')}`,
    lastName: 'Example',
    droppedAfter: null
  }));
  const pod = VIEW.tournament.pods[0]!;
  const round = pod.rounds.at(-1)!;
  const matches = Array.from({ length: 32 }, (_, i) => ({
    table: i + 1,
    p1: players[i * 2]!.id,
    p2: players[i * 2 + 1]!.id,
    outcome: 'pending' as const,
    timestamp: ''
  }));
  return {
    ...VIEW,
    decks: {},
    settings: {
      ...VIEW.settings,
      display: {
        id: 'pages',
        name: 'Pages',
        storeId: 'store',
        options: { scale: 1, layout: 'tables', pageSeconds: 15 }
      }
    },
    tournament: {
      ...VIEW.tournament,
      players,
      pods: [
        {
          ...pod,
          playerIds: players.map(p => p.id),
          rounds: [{ ...round, status: 'paired', startTime: '', clockStartedAt: null, matches }]
        }
      ]
    }
  };
}

test('a large big screen with no preset scrolls its tables rather than paging them', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await mockApi(page, { ...largeDisplayView(), settings: { ...VIEW.settings, display: null } });
  await page.goto(`/t/${CODE}?screen=1`);
  await expect(page.getByRole('region', { name: 'Pairings' })).toBeVisible();
  await expect(page.locator('.tm-screen-pagination')).toHaveCount(0);
});

test('a large big screen fits dense pages and keeps them stationary under reduced motion', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.clock.install();
  await mockApi(page, largeDisplayView());
  await page.goto(`/t/${CODE}?screen=1`);
  const rows = page.locator('.tm-screen-dense li');
  await expect(rows.first()).toBeVisible();
  expect(await rows.count()).toBeGreaterThan(5);
  await expect(page.locator('.tm-screen-pagination')).toContainText('Page 1 of');
  const first = (await rows.first().textContent()) ?? '';
  await page.clock.fastForward(35_000);
  await expect(rows.first()).toHaveText(first);
  // The page buttons are the laptop's: hidden from the room until the pointer moves.
  const next = page.getByRole('button', { name: 'Next page' });
  expect(await next.evaluate(el => getComputedStyle(el).opacity)).toBe('0');
  await page.mouse.move(400, 400);
  await next.click();
  await expect(rows.first()).not.toHaveText(first);
  await page.keyboard.press('ArrowLeft');
  await expect(rows.first()).toHaveText(first);
  const bounds = await page.locator('.tm-screen-pagination').boundingBox();
  expect((bounds?.y ?? 0) + (bounds?.height ?? 0)).toBeLessThanOrEqual(1080);
  await expect(page.getByRole('radio', { name: 'Off', exact: true })).toHaveAttribute('aria-checked', 'true');
});

test('a stream overlay is clear from its first paint, and stays clear while its event cannot load', async ({
  page
}) => {
  await page.clock.install();
  let up = false;
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/me') {
      return route.fulfill({ json: { user: null, providers: [] } });
    }
    return up ? route.fulfill({ json: VIEW }) : route.fulfill({ status: 503, json: { error: 'Unavailable' } });
  });
  const held = deferred<void>();
  await page.route(`**/${chunkOf('src/pages/tournaments/PublicEvent.tsx')}`, async route => {
    await held.promise;
    await route.continue();
  });
  const failed = page.waitForResponse(response => response.url().includes(`/api/tournaments/${CODE}`));
  await page.goto(`/t/${CODE}?stream=table&table=1`);
  await expect(page.locator('.site-head')).toBeHidden();
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
  held.resolve();
  expect((await failed).status()).toBe(503);
  await page.clock.fastForward(1_000);
  await expect(page.getByRole('heading', { name: 'Couldn’t load this event' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  await expect(page.locator('.site-head')).toBeHidden();
  // It keeps trying on its own, and the bar comes in once the event loads.
  up = true;
  await page.clock.fastForward(11_000);
  await expect(page.locator('.tm-stream-bar')).toBeVisible();
});

test('a stream overlay whose code fails draws nothing over the game and comes back on its own once the site answers', async ({
  page
}) => {
  await page.clock.install();
  await mockApi(page);
  let offline = true;
  const chunk = chunkOf('src/pages/tournaments/StreamOverlay.tsx');
  await page.route(`**/${chunk}`, route => (offline ? route.abort('internetdisconnected') : route.continue()));
  await page.route(
    url => url.pathname === '/',
    route => (offline ? route.abort('internetdisconnected') : route.continue())
  );
  const failed = page.waitForEvent('requestfailed', request => request.url().includes(chunk));
  await page.goto(`/t/${CODE}?stream=table&table=1`);
  await failed;
  await page.clock.fastForward(1_000);
  await expect(page.getByRole('heading', { name: 'Something went wrong' })).toHaveCount(0);
  await expect(page.getByRole('button')).toHaveCount(0);
  await expect(page.locator('.tm-stream')).toHaveCount(0);
  offline = false;
  await page.clock.fastForward(15_000);
  await expect(page.locator('.tm-stream-bar')).toBeVisible();
});

test('the big screen hides the site’s head from the first paint, and leaving it brings the head back', async ({
  page
}) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.addInitScript(() => {
    const shifts = { total: 0 };
    Object.assign(window, { shifts });
    new PerformanceObserver(list => {
      for (const entry of list.getEntries() as (PerformanceEntry & { value: number })[]) {
        shifts.total += entry.value;
      }
    }).observe({ type: 'layout-shift', buffered: true });
  });
  await mockApi(page, largeDisplayView());
  const held = deferred<void>();
  await page.route(`**/${chunkOf('src/pages/tournaments/BigScreen.tsx')}`, async route => {
    await held.promise;
    await route.continue();
  });
  await page.goto(`/t/${CODE}?screen=1`);
  await expect(page.locator('.site-head')).toBeHidden();
  held.resolve();
  await expect(page.locator('.tm-screen-dense li').first()).toBeVisible();
  expect(await page.evaluate(() => (window as Window & { shifts?: { total: number } }).shifts?.total)).toBeLessThan(
    0.01
  );
  await page.evaluate(() => {
    const link = Object.assign(document.createElement('a'), { href: '/privacy', textContent: 'Privacy' });
    document.body.append(link);
  });
  await page.getByRole('link', { name: 'Privacy', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Privacy Policy' })).toBeVisible();
  await expect(page.locator('.site-head')).toBeVisible();
});

function presetView(): TournamentView {
  const view = largeDisplayView();
  view.settings = {
    ...view.settings,
    display: {
      id: 'tv',
      name: 'Wall TV',
      storeId: 'store',
      options: { scale: 1.5, layout: 'alphabetical', pageSeconds: 15 }
    }
  };
  return view;
}

test('a timed preset under reduced motion stands still until resumed, and pauses on the page it shows', async ({
  page
}) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.clock.install();
  await mockApi(page, presetView());
  await page.goto(`/t/${CODE}?screen=1`);
  const rows = page.locator('.tm-screen-dense li');
  const pager = page.locator('.tm-screen-pagination');
  await expect(rows.first()).toBeVisible();
  expect(await page.locator('.tm-screen-dense').evaluate(el => getComputedStyle(el).fontSize)).toBe('48px');
  await page.clock.fastForward(16_000);
  await expect(pager).toContainText('Page 1 of');
  await page.mouse.move(400, 400);
  await page.getByRole('button', { name: 'Resume pages' }).click();
  await page.clock.fastForward(16_000);
  await expect(pager).toContainText('Page 2 of');
  await page.mouse.move(420, 420);
  await page.getByRole('button', { name: 'Pause pages' }).click();
  await page.clock.fastForward(32_000);
  await expect(pager).toContainText('Page 2 of');
  await expect(page.getByRole('button', { name: 'Resume pages' })).toBeVisible();
  // A smaller screen keeps the first row it showed in view rather than starting over.
  const firstShown = (await rows.first().textContent()) ?? '';
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(pager).not.toContainText('Page 1 of');
  await expect(rows.filter({ hasText: firstShown })).toHaveCount(1);
});

test('timed pages turn on their own, and Auto scroll Off stops them where they are', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.clock.install();
  await mockApi(page, presetView());
  await page.goto(`/t/${CODE}?screen=1`);
  const pager = page.locator('.tm-screen-pagination');
  await expect(pager).toContainText('Page 1 of');
  // The room sees how long the page has left, filling over its time.
  await expect(pager.locator('.tm-screen-page-time')).toHaveAttribute('style', /animation-duration: 15s/);
  await page.clock.fastForward(16_000);
  await expect(pager).toContainText('Page 2 of');
  await page.mouse.move(400, 400);
  await page.getByRole('radio', { name: 'Off', exact: true }).click();
  await page.clock.fastForward(32_000);
  await expect(pager).toContainText('Page 2 of');
  await expect(page.getByRole('button', { name: 'Resume pages' })).toBeVisible();
});

test('the display reacquires its wake lock after returning to view', async ({ page }) => {
  await page.addInitScript(() => {
    let asks = 0;
    let current: EventTarget;
    let hidden = false;
    Object.defineProperty(document, 'hidden', { get: () => hidden, configurable: true });
    Object.defineProperty(navigator, 'wakeLock', {
      value: {
        request: async () => {
          asks += 1;
          current = new EventTarget();
          return Object.assign(current, { release: async () => current.dispatchEvent(new Event('release')) });
        }
      }
    });
    Object.assign(window, {
      wakeTest: {
        asks: () => asks,
        hide: () => {
          hidden = true;
          current.dispatchEvent(new Event('release'));
          document.dispatchEvent(new Event('visibilitychange'));
        },
        show: () => {
          hidden = false;
          document.dispatchEvent(new Event('visibilitychange'));
        }
      }
    });
  });
  await mockApi(page);
  await page.goto(`/t/${CODE}?screen=1`);
  const asks = () => page.evaluate(() => (window as unknown as { wakeTest: { asks: () => number } }).wakeTest.asks());
  await expect.poll(asks).toBe(1);
  await page.evaluate(() => (window as unknown as { wakeTest: { hide: () => void } }).wakeTest.hide());
  await page.evaluate(() => (window as unknown as { wakeTest: { show: () => void } }).wakeTest.show());
  await expect.poll(asks).toBe(2);
});

test('setup recovers after cancel and reload @mobile', async ({ page }) => {
  const submissions = await mockOrganizer(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'Start an event' }).click();
  await page.getByRole('textbox', { name: 'Event name' }).fill('Recovered setup');
  await page.getByRole('combobox', { name: 'Event type', exact: true }).selectOption('local');
  await page.locator('#setup-starts').fill('2026-10-18T12:00');
  await page.locator('#setup-fee').fill('12.5');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.reload();
  await page.getByRole('button', { name: 'Start an event' }).click();
  await expect(page.getByRole('textbox', { name: 'Event name' })).toHaveValue('Recovered setup');
  await expect(page.locator('#setup-starts')).toHaveValue('2026-10-18T12:00');
  await expect(page.locator('#setup-fee')).toHaveValue('12.5');
  await page.getByRole('button', { name: 'Create event' }).click();
  await expect(page.locator('.tm-error')).toHaveText('Fixture submission');
  expect(submissions).toEqual([
    expect.objectContaining({ roundTime: 30, settings: expect.objectContaining({ entryFee: 12.5 }) })
  ]);
});

test('setup offers each set’s Prerelease as a format', async ({ page }) => {
  const submissions = await mockOrganizer(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'Start an event' }).click();
  await page.getByRole('textbox', { name: 'Event name' }).fill('Delta Reign Prerelease');
  await page.getByRole('combobox', { name: 'Event type', exact: true }).selectOption('prerelease');
  const format = page.locator('#setup-format');
  await expect(format.locator('optgroup[label="Prerelease"] option').first()).toHaveText('Delta Reign Prerelease');
  await format.selectOption('Delta Reign Prerelease');
  await page.getByRole('button', { name: 'Create event' }).click();
  await expect(page.locator('.tm-error')).toHaveText('Fixture submission');
  expect(submissions).toMatchObject([{ settings: { format: 'Delta Reign Prerelease' } }]);
});

test('community setup shows an occupied date before creation @mobile', async ({ page }) => {
  await mockOrganizer(page);
  await page.route('**/api/me', route =>
    route.fulfill({
      json: {
        user: { id: 'community', name: 'Community', role: 'community', stores: [] },
        providers: []
      }
    })
  );
  await page.route('**/api/tournaments', route =>
    route.fulfill({
      json: {
        tournaments: [
          {
            code: 'TAKEND',
            name: 'Existing event',
            mode: 'swiss',
            role: 'owner',
            players: 0,
            startDate: '10/18/2026',
            communityDay: '2026-10-18',
            finished: true,
            rounds: 0,
            updatedAt: 0
          }
        ]
      }
    })
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'Start an event' }).click();
  await page.getByRole('textbox', { name: 'Event name' }).fill('Next event');
  await page.locator('#setup-starts').fill('2026-10-18T12:00');
  await expect(page.getByText('One community event per date', { exact: false })).toBeVisible();
  await expect(page.getByText('An event already uses 2026-10-18.', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create event' })).toBeDisabled();
  await page.locator('#setup-starts').fill('2026-10-19T12:00');
  await expect(page.getByRole('button', { name: 'Create event' })).toBeEnabled();
});

test('successful creation clears the setup draft', async ({ page }) => {
  await mockOrganizer(page);
  await page.route('**/api/tournaments', route =>
    route.request().method() === 'POST'
      ? route.fulfill({ status: 201, json: { code: CODE } })
      : route.fulfill({ json: { tournaments: [] } })
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'Start an event' }).click();
  await page.getByRole('textbox', { name: 'Event name' }).fill('Created event');
  await page.getByRole('combobox', { name: 'Event type', exact: true }).selectOption('local');
  await page.getByRole('button', { name: 'Create event' }).click();
  await expect(page).toHaveURL(new RegExp(`/host/${CODE}`));
  await page.goto('/');
  await page.getByRole('button', { name: 'Start an event' }).click();
  await expect(page.getByRole('textbox', { name: 'Event name' })).toHaveValue('');
  await expect(page.getByRole('combobox', { name: 'Event type', exact: true })).toHaveValue('cup');
});

test('TOM creation opens the known event when handle persistence fails', async ({ page }) => {
  await mockOrganizer(page);
  await page.addInitScript(source => {
    Object.assign(window, {
      showOpenFilePicker: async () => [{ name: 'event.tdf', getFile: async () => new File([source], 'event.tdf') }]
    });
    indexedDB.open = () => {
      throw new Error('Storage unavailable');
    };
  }, TDF_SOURCE);
  await page.route('**/api/tournaments', route =>
    route.request().method() === 'POST'
      ? route.fulfill({ status: 201, json: { code: CODE } })
      : route.fulfill({ json: { tournaments: [] } })
  );
  await page.route(`**/api/tournaments/${CODE}/manage*`, route =>
    new URL(route.request().url()).searchParams.has('since')
      ? route.fulfill({ status: 204 })
      : route.fulfill({ json: tomManage() })
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'Link .tdf file' }).click();
  await page.getByRole('checkbox', { name: 'I’ve created this event in Play! Tools' }).check();
  await page.getByRole('button', { name: 'Create event' }).click();
  await expect(page).toHaveURL(new RegExp(`/host/${CODE}`));
  await expect(page.getByRole('button', { name: 'Link .tdf file' })).toBeVisible();
  expect(await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('cm-event-setup:')))).toEqual(
    []
  );
});

test('automatic TOM polling preserves the last import timestamp and manual upload stops following', async ({
  page
}) => {
  await page.clock.install();
  let syncs = 0;
  const manual: unknown[] = [];
  await tomConsole(page, body => {
    syncs += 1;
    manual.push((JSON.parse(body) as { manual?: boolean }).manual);
    return { status: 200, json: { ...tomManage(), version: 5, revision: 'next' } };
  });
  await expect(saved(page)).toContainText('Saved by TOM');
  const file = await tomFile(page);
  await expect(file).toContainText('Following');
  await expect(file).toContainText('Last imported');
  const before = await file.locator('.tm-file-line').innerText();
  await page.clock.fastForward(10_000);
  expect(await file.locator('.tm-file-line').innerText()).toBe(before);
  expect(syncs).toBe(1);
  await file
    .locator('input[type="file"]')
    .setInputFiles({ name: 'manual.tdf', mimeType: 'text/xml', buffer: Buffer.from(TDF_SOURCE) });
  await expect(file).toContainText('Not linked');
  await expect(page.getByRole('button', { name: 'Link .tdf file' })).toBeVisible();
  await expect(file.getByRole('button', { name: 'Refresh .tdf' })).toHaveCount(0);
  expect(syncs).toBe(2);
  await page.clock.fastForward(10_000);
  expect(syncs).toBe(2);
  // Following the file is not an import the organizer chose; uploading one is, even unchanged.
  expect(manual).toEqual([undefined, true]);
});

test('manual TOM uploads show browser capability and the imported snapshot time', async ({ page }) => {
  const lastImportAt = Date.parse('2026-10-14T14:00:00Z');
  await tomConsole(
    page,
    () => ({ status: 200, json: { ...tomManage(), lastImportAt, version: 5, revision: 'next' } }),
    { following: false }
  );
  await expect(page.getByRole('button', { name: 'Upload .tdf' })).toBeVisible();
  const file = await tomFile(page);
  await expect(file).toContainText('Not linked');
  await expect(file).toContainText('This browser cannot follow files');
  await expect(page.getByRole('button', { name: 'Link .tdf file' })).toHaveCount(0);
  const before = await file.locator('.tm-file-line').innerText();
  await page
    .locator('.tm-tom-status input[type="file"]')
    .setInputFiles({ name: 'manual.tdf', mimeType: 'text/xml', buffer: Buffer.from(TDF_SOURCE) });
  await expect(file.locator('.tm-file-line')).not.toHaveText(before);
  await expect(file).toContainText('Not linked');
});

test('a failed manual upload preserves automatic TOM following', async ({ page }) => {
  let syncs = 0;
  await tomConsole(page, () => {
    syncs += 1;
    return synced();
  });
  await expect(saved(page)).toContainText('Saved by TOM');
  const file = await tomFile(page);
  await expect(file).toContainText('Following');
  await file
    .locator('input[type="file"]')
    .setInputFiles({ name: 'broken.tdf', mimeType: 'text/xml', buffer: Buffer.from('<broken>') });
  await expect(page.getByText('Could not parse the .tdf')).toBeVisible();
  await expect(file).toContainText('Following');
  expect(syncs).toBe(1);
  await page.evaluate(() => {
    const file = (window as unknown as { tdfFile: { text: string; modified: number } }).tdfFile;
    file.text = file.text.replace('Fixture Challenge', 'Updated Challenge');
    file.modified += 1;
  });
  await file.getByRole('button', { name: 'Refresh .tdf' }).click();
  await expect.poll(() => syncs).toBe(2);
  await expect(page.getByText('Could not parse the .tdf')).toHaveCount(0);
});

for (const size of [
  { width: 320, height: 480 },
  { width: 750, height: 342 }
]) {
  test(`player sheet keeps identity and actions in view at ${size.width}x${size.height} @mobile`, async ({ page }) => {
    await page.setViewportSize(size);
    await mockApi(page);
    await page.goto(`/t/${CODE}`);
    await page
      .locator('.tm-matches')
      .getByRole('button', { name: /Hedy Lamarr/ })
      .first()
      .click();
    const sheet = page.getByRole('dialog');
    await expect(sheet).toBeVisible();
    const geometry = await sheet.evaluate(el => {
      const rect = (selector: string) => el.querySelector(selector)!.getBoundingClientRect();
      const head = rect('.tm-sheet-head');
      const foot = rect('.tm-sheet-foot');
      const stats = [...el.querySelectorAll('.tm-sheet-stats dd')].map(dd => ({
        value: dd.getBoundingClientRect().right,
        cell: dd.parentElement!.getBoundingClientRect().right
      }));
      return { top: head.top, bottom: foot.bottom, height: window.innerHeight, stats };
    });
    expect(geometry.top).toBeGreaterThanOrEqual(0);
    expect(geometry.bottom).toBeLessThanOrEqual(geometry.height);
    expect(geometry.stats.every(stat => stat.value <= stat.cell)).toBe(true);
    // A landscape phone is wider than the phone layout but still a finger's tap.
    if (await page.evaluate(() => matchMedia('(pointer: coarse)').matches)) {
      const taps = await page
        .locator('.tm-sheet-foot .btn, .tm-you-signin')
        .evaluateAll(els => els.map(el => el.getBoundingClientRect().height));
      expect(taps.length).toBeGreaterThan(0);
      expect(taps.every(height => height >= 44)).toBe(true);
    }
    await sheet.getByRole('button', { name: 'This is me', exact: true }).click();
    await expect(sheet.getByRole('button', { name: 'Confirm', exact: true })).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Close', exact: true })).toBeInViewport();
    await expect(sheet.getByRole('button', { name: 'Cancel', exact: true })).toBeInViewport();
    await sheet.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(sheet.getByRole('button', { name: 'This is me', exact: true })).toBeVisible();
  });
}

function phoneLookupEvent() {
  let tournament = emptyTournament({ name: 'Phone Lookup' });
  const players = Array.from({ length: 64 }, (_, index) => ({
    firstName: index === 0 ? 'Peter' : index === 1 ? 'Patricia' : `Player${index}`,
    lastName: index < 2 ? 'Parker' : `Surname${index}`
  }));
  const commands = [
    ...players.map(player => ({ type: 'addPlayer' as const, player })),
    { type: 'pairRound' as const, pod: 'masters' as const }
  ];
  for (const command of commands) {
    const result = applyCommand(tournament, command, {
      now: 0,
      localTime: '10/10/2026 12:00:00',
      season: 2027,
      random: seededRandom(3)
    });
    if (!result.ok) {
      throw new Error(result.error);
    }
    ({ tournament } = result);
  }
  const publicKeys = assignKeys(tournament, {});
  const view: TournamentView = {
    ...VIEW,
    mode: 'swiss',
    tournament: publicTournament(tournament, publicKeys, true),
    settings: { ...DEFAULT_SETTINGS, sanctioned: false, playerReporting: false },
    divisions: publicDivisions(tournament, publicKeys, Date.now()),
    decks: {}
  };
  return { tournament, publicKeys, view };
}

for (const denied of ['local', 'both'] as const) {
  test(`64-player phone lookup confirms candidates with reporting off and ${denied} storage denied @mobile`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(blocked => {
      for (const key of blocked === 'both' ? ['localStorage', 'sessionStorage'] : ['localStorage']) {
        Object.defineProperty(window, key, {
          configurable: true,
          get() {
            throw new DOMException('Denied', 'SecurityError');
          }
        });
      }
    }, denied);
    const { tournament, publicKeys, view } = phoneLookupEvent();
    const errors = await mockApi(page, view);
    await publish(page, () => view);
    const requests: Record<string, unknown>[] = [];
    await page.route(`**/api/tournaments/${CODE}/report`, route => {
      const body = route.request().postDataJSON() as { lookup?: boolean; lastName: string; firstName?: string };
      requests.push(body);
      expect(body.lookup, 'lookup must not claim a seat').toBe(true);
      const candidates = lookupPlayers(tournament.players, body).map(player => {
        const shown = view.tournament.players.find(published => published.id === publicKeys[player.id])!;
        return { key: shown.id, firstName: shown.firstName, lastName: shown.lastName };
      });
      return route.fulfill({ json: { candidates, view } });
    });
    await page.goto(`/t/${CODE}`);
    await page.getByLabel('Last name', { exact: true }).fill('Perker');
    await page.getByRole('button', { name: 'Find my match' }).click();
    await expect(page.getByRole('button', { name: 'Show table' })).toHaveCount(2);
    // The count and the need for a first name are announced, and each choice is named for its player and table.
    const status = page.getByRole('status').filter({ hasText: 'matching player' });
    await expect(status).toHaveText('2 matching players. Add a first name to narrow the list.');
    const choices = page.getByRole('group', { name: 'Choose your player' }).getByRole('button');
    await expect(choices.filter({ hasText: 'Show table' })).toHaveCount(2);
    await expect(
      choices.and(page.getByRole('button', { name: /^Show table for Peter P\., Masters, Table \d+$/ }))
    ).toHaveCount(1);
    await expect(
      choices.and(page.getByRole('button', { name: /^Show table for Patricia P\., Masters, Table \d+$/ }))
    ).toHaveCount(1);
    await expect(page.locator('.tm-you-who')).toHaveCount(0);
    await page.getByLabel('First name', { exact: true }).fill('Piter');
    await page.getByRole('button', { name: 'Find my match' }).click();
    await expect(page.getByRole('button', { name: 'Show table' })).toHaveCount(1);
    await expect(status).toHaveText('1 matching player');
    await expect(page.locator('.tm-lookup-match')).toContainText('Peter P.');
    await expect(page.locator('.tm-you-who')).toHaveCount(0);
    await page.getByRole('button', { name: 'Show table' }).click();
    await expect(page.locator('.tm-you-big')).toContainText('Table');
    await expect(page.locator('.tm-you-who')).toContainText('Peter P.');
    await expect(page.getByRole('button', { name: 'Report result' })).toHaveCount(0);
    if (denied === 'local') {
      await page.reload();
      await expect(page.locator('.tm-you-who')).toContainText('Peter P.');
      expect(requests).toHaveLength(2);
    }
    expect(errors).toEqual([]);
  });
}

test('a remembered lookup keeps its target when reporting is confirmed beside another signed-in player', async ({
  page
}) => {
  const accountPlayer = tdf.players.find(player => player.lastName === 'Jackson')!;
  const selectedPlayer = tdf.players.find(player => player.lastName === 'Perlman')!;
  const accountKey = keys[accountPlayer.id]!;
  const selectedKey = keys[selectedPlayer.id]!;
  const view: TournamentView = {
    ...VIEW,
    settings: { ...VIEW.settings, playerReporting: true },
    viewer: {
      role: null,
      me: accountKey,
      via: 'pop',
      signedIn: true,
      claim: { popId: accountPlayer.id, birthYear: yearOf('Jackson') }
    }
  };
  await mockApi(page, view);
  await page.addInitScript(({ code, key }) => sessionStorage.setItem(`cm-tournament-me:${code}`, key), {
    code: CODE,
    key: selectedKey
  });
  const reports: { popId?: string; reportToken?: string; result?: string }[] = [];
  await page.route(`**/api/tournaments/${CODE}/report`, route => {
    const body = route.request().postDataJSON() as (typeof reports)[number];
    const selected = body.popId === selectedPlayer.id;
    if (body.result) {
      reports.push(body);
    }
    return route.fulfill({
      json: {
        key: selected ? selectedKey : accountKey,
        view,
        reporter: true,
        linked: !selected,
        ...(selected ? { reportToken: 'selected-token' } : {})
      }
    });
  });
  await page.goto(`/t/${CODE}`);
  await expect(page.locator('.tm-you-who')).toContainText('Radia Perlman');
  await page.getByRole('button', { name: 'Report result' }).click();
  // The claim form replaces Report result, and Cancel backs out of it.
  await expect(page.getByRole('button', { name: 'Report result' })).toHaveCount(0);
  await page.locator('.tm-you-panel').getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Confirm reporting player' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Report result' }).click();
  await page.getByLabel('Player ID', { exact: true }).fill(selectedPlayer.id);
  await page.getByLabel('Birth year', { exact: true }).fill(yearOf('Perlman'));
  await page.getByRole('button', { name: 'Confirm reporting player' }).click();
  await expect(page.locator('.tm-you-who')).toContainText('Radia Perlman');
  await page.getByRole('button', { name: 'I won', exact: true }).click();
  await expect.poll(() => reports.length).toBe(1);
  expect(reports[0]).toMatchObject({ popId: selectedPlayer.id, reportToken: 'selected-token', result: 'win' });
});

test('a store’s setup starts in its zone and asks no venue: the store is where', async ({ page }) => {
  const submissions = await mockOrganizer(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'Start an event' }).click();
  await expect(page.getByRole('combobox', { name: 'Time zone' })).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Venue' })).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Address' })).toHaveCount(0);
  await page.getByRole('textbox', { name: 'Event name' }).fill('Sunday Cup');
  await page.getByRole('checkbox', { name: 'I’ve created this event in Play! Tools' }).check();
  await page.getByRole('button', { name: 'Create event' }).click();
  await expect(page.locator('.tm-error')).toHaveText('Fixture submission');
  expect(submissions).toEqual([
    expect.objectContaining({
      settings: expect.objectContaining({ timeZone: 'America/Chicago', venue: '', address: '' })
    })
  ]);
});

test('a community event’s setup asks an optional venue and address', async ({ page }) => {
  const submissions = await mockOrganizer(page);
  await page.route('**/api/me', route =>
    route.fulfill({
      json: { user: { id: 'community', name: 'Community', role: 'community', stores: [] }, providers: [] }
    })
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'Start an event' }).click();
  await page.getByRole('textbox', { name: 'Event name' }).fill('Thursday Night Local');
  await expect(page.getByRole('checkbox', { name: 'Sanctioned', exact: true })).toHaveCount(0);
  await page.getByRole('textbox', { name: 'Venue' }).fill('Test Games');
  await page.getByRole('button', { name: 'Create event' }).click();
  await expect(page.locator('.tm-error')).toHaveText('Fixture submission');
  expect(submissions).toEqual([
    expect.objectContaining({ store: null, settings: expect.objectContaining({ venue: 'Test Games', address: '' }) })
  ]);
});

/** The fixture event before round 1 pairs, when the venue and times still lead the page. */
const unpairedTournament = () => ({
  ...VIEW.tournament,
  pods: VIEW.tournament.pods.map(pod => ({ ...pod, rounds: [] }))
});

test.describe('a viewer in another time zone', () => {
  test.use({ timezoneId: 'America/Los_Angeles' });

  test('sees the venue and each time in the event’s zone and their own @mobile', async ({ page }) => {
    const settings = {
      ...VIEW.settings,
      timeZone: 'America/Chicago',
      startsAt: '2026-10-18T12:00',
      checkInAt: '2026-10-18T11:30',
      venue: 'Test Games',
      address: '100 Main Street'
    };
    await mockApi(page, { ...VIEW, tournament: unpairedTournament(), settings });
    await page.goto(`/t/${CODE}`);
    const logistics = page.locator('.tm-logistics');
    await expect(logistics.getByRole('row', { name: /Venue/ })).toContainText('Test Games100 Main Street');
    await expect(logistics.getByRole('row', { name: /Check-in/ })).toContainText('11:30 AM CDT');
    await expect(logistics.getByRole('row', { name: /Check-in/ })).toContainText('Your time: Sun, Oct 18, 9:30 AM PDT');
    await expect(logistics.getByRole('row', { name: /Starts/ })).toContainText('Your time: Sun, Oct 18, 10:00 AM PDT');
    await expect(page.locator('.hero-meta')).toContainText('12:00 PM CDT');
  });

  test('sees an event without a zone as it was written, with no second time', async ({ page }) => {
    await mockApi(page, {
      ...VIEW,
      tournament: unpairedTournament(),
      settings: { ...VIEW.settings, startsAt: '2026-10-18T12:00', checkInAt: '2026-10-18T11:30' }
    });
    await page.goto(`/t/${CODE}`);
    await expect(page.locator('.tm-logistics')).toContainText('11:30 AM');
    await expect(page.locator('.tm-logistics')).not.toContainText('Your time');
  });
});

test('a store’s event links its venue to the store’s page @mobile', async ({ page }) => {
  const settings = { ...VIEW.settings, venue: 'Test Games', address: '100 Main Street' };
  await mockApi(page, { ...VIEW, tournament: unpairedTournament(), settings, store: 'test-games' });
  await page.goto(`/t/${CODE}`);
  await expect(page.locator('.tm-logistics').getByRole('link', { name: 'Test Games' })).toHaveAttribute(
    'href',
    '/stores/test-games'
  );
});

test('a reporting player asks staff to drop them and can take it back until staff answer @mobile', async ({ page }) => {
  const view = { ...VIEW, settings: { ...VIEW.settings, playerReporting: true } };
  await mockApi(page, view);
  await publish(page, () => view);
  const mary = tdf.players.find(player => player.lastName === 'Jackson');
  const key = keys[mary?.id ?? ''] ?? '';
  const asked: { request?: string; cancel?: boolean; reportToken?: string }[] = [];
  await page.route(`**/api/tournaments/${CODE}/report`, route => {
    const body = route.request().postDataJSON() as { lookup?: boolean; device: string; request?: string };
    if (body.lookup) {
      return route.fulfill({ json: { candidates: [{ key, firstName: 'Mary', lastName: 'Jackson' }], view } });
    }
    if (body.request) {
      asked.push(body);
      const cancelled = asked.at(-1)?.cancel === true;
      const made = { id: 'request-1', player: key, kind: 'drop' as const, at: Date.now() };
      // As the server keeps it: a cancelled request stays, marked, and reads to the player as none.
      const requests = [
        cancelled
          ? { ...made, status: 'cancelled' as const, answeredAt: Date.now() }
          : { ...made, status: 'open' as const }
      ];
      return route.fulfill({ json: { key, view: { ...view, requests }, reporter: true } });
    }
    return route.fulfill({ json: { key, view, reporter: true, reportToken: 'phone-token' } });
  });
  await page.goto(`/t/${CODE}`);
  await page.getByLabel('Last name', { exact: true }).fill('Jackson');
  await page.getByRole('button', { name: 'Find my match' }).click();
  await page.getByRole('button', { name: 'Show table' }).click();
  await expect(page.getByRole('button', { name: 'Request drop' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Report result' }).click();
  await page.getByLabel('Player ID', { exact: true }).fill(mary?.id ?? '');
  await page.getByLabel('Birth year').fill(yearOf('Jackson'));
  await page.getByRole('button', { name: 'Confirm reporting player' }).click();
  await page.getByRole('button', { name: 'Request drop' }).click();
  await page.getByRole('button', { name: 'Ask staff' }).click();
  await expect(page.locator('.tm-you-requests')).toContainText('Drop requested');
  expect(asked[0]).toMatchObject({ request: 'drop', reportToken: 'phone-token' });
  await expect(page.getByRole('button', { name: 'Request drop' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Cancel request' }).click();
  await expect(page.getByRole('button', { name: 'Request drop' })).toBeVisible();
  expect(asked[1]).toMatchObject({ request: 'drop', cancel: true });
});

test('with divisions on their own clocks, the running one leads and the one waiting says so', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  const pod = VIEW.tournament.pods[0]!;
  const round = pod.rounds.at(-1)!;
  const division = (category: 'masters' | 'senior', clock: Partial<typeof round>) => ({
    ...pod,
    category,
    rounds: [...pod.rounds.slice(0, -1), { ...round, ...clock }]
  });
  const view: TournamentView = {
    ...VIEW,
    tournament: {
      ...VIEW.tournament,
      pods: [
        division('masters', { startTime: '', clockStartedAt: null, timeLeft: 3000 }),
        division('senior', { startTime: '10:00', clockStartedAt: Date.now(), timeLeft: 2322 })
      ]
    }
  };
  await mockApi(page, view);
  await page.goto(`/t/${CODE}?screen=1`);
  const [lead, side] = [0, 1].map(i => page.locator('.tm-screen-big-clock.is-divisions > li').nth(i));
  await expect(lead!.locator('p')).toHaveText('Seniors · Round 2');
  await expect(lead!.getByRole('timer')).toHaveText(/^3[0-8]:\d\d$/);
  await expect(page.locator('.tm-screen-big-clock.is-divisions > li')).toHaveCount(2);
  await expect(side!).toContainText('Not started');
  await expect(side!.locator('p')).toHaveText('Masters · Round 2');
  // Side by side at one size: neither division's clock outranks the other.
  const widths = await page
    .locator('.tm-screen-big-clock.is-divisions > li')
    .evaluateAll(clocks => clocks.map(clock => Math.round(clock.getBoundingClientRect().width)));
  expect(widths[0]).toBe(widths[1]);
  // Each clock names its division, so the header does not speak for one of them.
  await expect(page.locator('.tm-screen-status')).toHaveCount(0);
  // The public page describes the division running, then the one a visitor picks.
  await page.goto(`/t/${CODE}`);
  const status = page.locator('.tm-public .tm-status');
  await expect(status).toHaveText(/^Seniors · Round 2 · /);
  await page.getByRole('radio', { name: 'Masters', exact: true }).click();
  await expect(status).toHaveText(/^Masters · Round 2 · /);
});

test('a store event picks its big screen preset on the Settings tab', async ({ page }) => {
  await tomConsole(page, () => ({ status: 200, json: tomManage() }), { following: false });
  const preset = { id: 'wall', name: 'Wall TV', options: { scale: 1.5, layout: 'alphabetical', pageSeconds: 15 } };
  const picked: unknown[] = [];
  await page.route(`**/api/tournaments/${CODE}/display`, route => {
    if (route.request().method() === 'PUT') {
      picked.push(route.request().postDataJSON());
      const display = { ...preset, storeId: 'store-1' };
      return route.fulfill({ json: { ...tomManage(), settings: { ...DEFAULT_SETTINGS, display } } });
    }
    return route.fulfill({ json: { presets: [preset], selected: null } });
  });
  await page.getByRole('tab', { name: 'Settings' }).click();
  const select = page.getByLabel('Display preset');
  await expect(select).toHaveValue('');
  await select.selectOption('wall');
  await expect.poll(() => picked).toEqual([{ preset: 'wall' }]);
  await expect(select).toHaveValue('wall');
});

test('a big screen preset picked while another saves stays picked, and saves after it', async ({ page }) => {
  await tomConsole(page, () => ({ status: 200, json: tomManage() }), { following: false });
  const presets = [
    { id: 'wall', name: 'Wall TV', options: { scale: 1.5, layout: 'alphabetical', pageSeconds: 15 } },
    { id: 'gym', name: 'Gym TV', options: { scale: 1, layout: 'auto', pageSeconds: 20 } }
  ];
  const answer = deferred<void>();
  const picked: unknown[] = [];
  await page.route(`**/api/tournaments/${CODE}/display`, async route => {
    if (route.request().method() !== 'PUT') {
      return route.fulfill({ json: { presets, selected: null } });
    }
    const body = route.request().postDataJSON() as { preset: string };
    // Each save is a newer version, so whichever answer lands last, the later pick stands.
    const version = tomManage().version + picked.push(body);
    await answer.promise;
    const display = { ...presets.find(preset => preset.id === body.preset)!, storeId: 'store-1' };
    return route.fulfill({ json: { ...tomManage(), version, settings: { ...DEFAULT_SETTINGS, display } } });
  });
  await page.getByRole('tab', { name: 'Settings' }).click();
  const select = page.getByLabel('Display preset');
  await expect(select.locator('option', { hasText: 'Gym TV' })).toHaveCount(1);
  await select.selectOption('wall');
  await expect.poll(() => picked).toEqual([{ preset: 'wall' }]);
  await select.selectOption('gym');
  answer.resolve();
  await expect.poll(() => picked).toEqual([{ preset: 'wall' }, { preset: 'gym' }]);
  await expect(select).toHaveValue('gym');
});

test('a refused big screen preset save keeps the pick to try again', async ({ page }) => {
  await tomConsole(page, () => ({ status: 200, json: tomManage() }), { following: false });
  const preset = { id: 'wall', name: 'Wall TV', options: { scale: 1.5, layout: 'alphabetical', pageSeconds: 15 } };
  await page.route(`**/api/tournaments/${CODE}/display`, route =>
    route.request().method() === 'PUT'
      ? route.fulfill({ status: 503, json: { error: 'Try again shortly' } })
      : route.fulfill({ json: { presets: [preset], selected: null } })
  );
  await page.getByRole('tab', { name: 'Settings' }).click();
  const select = page.getByLabel('Display preset');
  await expect(select.locator('option', { hasText: 'Wall TV' })).toHaveCount(1);
  await select.selectOption('wall');
  await expect(page.getByText('Try again shortly')).toBeVisible();
  await expect(select).toHaveValue('wall');
});

test('a sole division whose clock is paused says so under the clock', async ({ page }) => {
  const pod = VIEW.tournament.pods[0]!;
  const round = { ...pod.rounds.at(-1)!, startTime: '10:00', clockStartedAt: null, timeLeft: 1325 };
  const view: TournamentView = {
    ...VIEW,
    tournament: { ...VIEW.tournament, pods: [{ ...pod, rounds: [...pod.rounds.slice(0, -1), round] }] }
  };
  await mockApi(page, view);
  await page.goto(`/t/${CODE}?screen=1`);
  await expect(page.locator('.tm-screen-big-clock').getByRole('timer')).toHaveText('22:05');
  await expect(page.locator('.tm-screen-big-clock p')).toHaveText('Paused');
});

test('an open list leads the player sheet as cards, as rows, and one card large @mobile', async ({ page }) => {
  const view = {
    ...VIEW,
    settings: { ...VIEW.settings, decklists: 'open' }
  } satisfies TournamentView;
  await mockApi(page, view);
  const hedy = keys[tdf.players.find(p => p.lastName === 'Lamarr')!.id]!;
  const asked: string[] = [];
  await page.route(`**/api/tournaments/${CODE}/lists?*`, route => {
    asked.push(new URL(route.request().url()).searchParams.get('player') ?? '');
    return route.fulfill({
      json: {
        list: {
          mode: 'digital',
          deck: 'Pokémon: 4\n4 Dreepy TWM 128\n\nTrainer: 4\n2 Arven SVI 166\n1 Mystery Card\n1 Lost Print ZZZ 1\n\nEnergy: 3\n3 Basic {P} Energy'
        }
      }
    });
  });
  // A missing mirror image tries the original; a print absent from both looks to the index, then draws its name.
  await page.route('**/card-images/**', route =>
    ['/ZZZ/', '/TWM/'].some(set => route.request().url().includes(set))
      ? route.fulfill({ status: 404 })
      : route.fulfill({
          contentType: 'image/png',
          body: readFileSync(new URL('../../static/img/substitute.png', import.meta.url))
        })
  );
  await page.route('https://limitlesstcg.nyc3.cdn.digitaloceanspaces.com/tpci/**', route =>
    route.request().url().includes('/ZZZ/')
      ? route.fulfill({ status: 404 })
      : route.fulfill({
          contentType: 'image/png',
          body: readFileSync(new URL('../../static/img/substitute.png', import.meta.url))
        })
  );
  // A Trainer neither has a print of draws as the one the main site's index gives its name.
  await page.route('**/assets/card-synonyms.json', route =>
    route.fulfill({ json: { synonyms: {}, canonicals: { 'Lost Print': 'Lost Print::PAL::185' }, prints: {} } })
  );
  await page.goto(`/t/${CODE}`);
  await page
    .locator('.tm-matches')
    .getByRole('button', { name: /Hedy Lamarr/ })
    .first()
    .click();
  const sheet = page.getByRole('dialog');
  const grid = sheet.locator('.tm-open-grid');
  await expect(grid.locator('.tm-open-card')).toHaveCount(5);
  expect(asked).toEqual([hedy]);
  // The list sits above the record.
  expect(
    await sheet.evaluate(el => {
      const list = el.querySelector('.tm-open-list')!;
      const stats = el.querySelector('.tm-sheet-stats')!;
      return Boolean(list.compareDocumentPosition(stats) & Node.DOCUMENT_POSITION_FOLLOWING);
    })
  ).toBe(true);
  await expect(sheet.locator('.tm-open-meta')).toHaveText('Pokémon 4 · Trainer 4 · Energy 311 cards');
  await expect(grid.locator('img')).toHaveCount(4);
  await expect(grid.locator('.tm-art-missing')).toHaveText(['Mystery Card']);
  await expect(grid.locator('img').nth(2)).toHaveAttribute('src', /\/PAL\/PAL_185_R_EN_SM\.webp$/);
  await expect(grid.locator('img').first()).toHaveAttribute('src', /TWM_128_R_EN_SM\.png$/);
  // Basic Energy draws from its Scarlet & Violet print whatever the line names.
  await expect(grid.locator('img').last()).toHaveAttribute('src', /\/SVE\/SVE_005_R_EN_SM\.webp$/);

  await sheet.getByRole('radio', { name: 'List' }).click();
  await expect(sheet.locator('.tm-open-row')).toHaveCount(5);
  await expect(sheet.locator('.tm-open-rows-head')).toHaveText(['Pokémon4', 'Trainer4', 'Energy3']);
  await sheet.locator('.tm-open-row').first().click();
  const peek = page.getByRole('dialog', { name: 'Dreepy' });
  await expect(peek).toContainText('4 × Dreepy TWM 128');
  await expect(peek.locator('img')).toHaveAttribute('src', /TWM_128_R_EN_LG\.png$/);
  await page.keyboard.press('Escape');
  await expect(peek).toBeHidden();
  await expect(sheet).toBeVisible();
  await expect(sheet.locator('.tm-open-row').first()).toBeFocused();
});

test('a sheet whose open list is still loading puts focus on Close once it shows', async ({ page }) => {
  await mockApi(page, { ...VIEW, settings: { ...VIEW.settings, decklists: 'open' } });
  await page.route(`**/api/tournaments/${CODE}/lists?*`, route =>
    route.fulfill({ json: { list: { mode: 'paper', deck: '' } } })
  );
  const held = deferred<void>();
  await page.route(`**/${chunkOf('src/pages/tournaments/OpenList.tsx')}`, async route => {
    await held.promise;
    await route.continue();
  });
  await page.goto(`/t/${CODE}`);
  await page
    .locator('.tm-matches')
    .getByRole('button', { name: /Hedy Lamarr/ })
    .first()
    .click();
  held.resolve();
  const sheet = page.getByRole('dialog');
  await expect(sheet).toContainText('Handed in on paper.');
  await expect(sheet.getByRole('button', { name: 'Close' })).toBeFocused();
});

test('a result at another table leaves an open list as it is, asked for once', async ({ page }) => {
  let view: TournamentView = { ...VIEW, settings: { ...VIEW.settings, decklists: 'open' } };
  await mockApi(page, view);
  await publish(page, () => view);
  let asked = 0;
  await page.route(`**/api/tournaments/${CODE}/lists?*`, route => {
    asked += 1;
    return route.fulfill({ json: { list: { mode: 'paper', deck: '' } } });
  });
  await page.goto(`/t/${CODE}`);
  await page
    .locator('.tm-matches')
    .getByRole('button', { name: /Hedy Lamarr/ })
    .first()
    .click();
  const sheet = page.getByRole('dialog');
  await expect(sheet).toContainText('Handed in on paper.');
  view = { ...afterOneResult(), settings: view.settings };
  await announce(page, view.version);
  await expect(page.locator('.tm-matches tbody tr:not(.tm-group-row)').filter({ hasText: 'In progress' })).toHaveCount(
    1
  );
  view = { ...view, version: view.version + 1, settings: { ...view.settings, venue: 'Hall B' } };
  await announce(page, view.version);
  await expect(page.locator('.hero-meta').getByRole('link', { name: 'Hall B' })).toHaveAttribute(
    'href',
    /google\.com\/maps\/search\/.*Hall%20B/
  );
  await expect(sheet).toContainText('Handed in on paper.');
  expect(asked).toBe(1);
});

test('on a phone held sideways one card large shows whole, with its name and Close', async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await mockApi(page, { ...VIEW, settings: { ...VIEW.settings, decklists: 'open' } });
  await page.route(`**/api/tournaments/${CODE}/lists?*`, route =>
    route.fulfill({ json: { list: { mode: 'digital', deck: 'Trainer: 4\n4 Arven SVI 166' } } })
  );
  const png = readFileSync(new URL('../../static/img/substitute.png', import.meta.url));
  await page.route(/card-images|limitlesstcg/, route => route.fulfill({ contentType: 'image/png', body: png }));
  await page.goto(`/t/${CODE}`);
  await page
    .locator('.tm-matches')
    .getByRole('button', { name: /Hedy Lamarr/ })
    .first()
    .click();
  await page.getByRole('dialog').locator('.tm-open-card').click();
  const peek = page.getByRole('dialog', { name: 'Arven' });
  const [art, close] = await Promise.all([
    peek.locator('img').boundingBox(),
    peek.getByRole('button', { name: 'Close' }).boundingBox()
  ]);
  expect(art?.y ?? -1).toBeGreaterThanOrEqual(0);
  expect((close?.y ?? 0) + (close?.height ?? 0)).toBeLessThanOrEqual(390);
});

test('a name that opens a pasted list is marked, and a paper one is not', async ({ page }) => {
  await mockApi(page, { ...VIEW, settings: { ...VIEW.settings, decklists: 'open' } });
  const hedy = tdf.players.find(p => p.lastName === 'Lamarr')!;
  const other = tdf.players.find(p => p !== hedy)!;
  await page.route(`**/api/tournaments/${CODE}/lists`, route => route.fulfill({ json: { players: [keys[hedy.id]] } }));
  await page.goto(`/t/${CODE}`);
  const seat = (name: RegExp) => page.locator('.tm-matches').getByRole('button', { name }).first();
  await expect(seat(/Hedy Lamarr/).getByRole('img', { name: 'Decklist' })).toBeVisible();
  await expect(
    seat(new RegExp(`${other.firstName} ${other.lastName}`)).getByRole('img', { name: 'Decklist' })
  ).toHaveCount(0);
  await page.getByRole('tab', { name: 'Standings', exact: true }).click();
  const standing = page.locator('.tm-standings').getByRole('button', { name: /Hedy Lamarr/ });
  await expect(standing.getByRole('img', { name: 'Decklist' })).toBeVisible();
});

test('a paper list says so, and an event whose lists are closed asks for none', async ({ page }) => {
  let asked = 0;
  const open = {
    ...VIEW,
    settings: { ...VIEW.settings, decklists: 'open' }
  } satisfies TournamentView;
  await mockApi(page, open);
  await page.route(`**/api/tournaments/${CODE}/lists?*`, route => {
    asked += 1;
    return route.fulfill({ json: { list: { mode: 'paper', deck: '' } } });
  });
  await page.goto(`/t/${CODE}`);
  await page
    .locator('.tm-matches')
    .getByRole('button', { name: /Hedy Lamarr/ })
    .first()
    .click();
  await expect(page.getByRole('dialog')).toContainText('Handed in on paper.');
  expect(asked).toBe(1);

  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await mockApi(page, VIEW);
  await page.route(`**/api/tournaments/${CODE}/lists?*`, route => {
    asked += 1;
    return route.abort();
  });
  await page.goto(`/t/${CODE}`);
  await page
    .locator('.tm-matches')
    .getByRole('button', { name: /Hedy Lamarr/ })
    .first()
    .click();
  await expect(page.getByRole('dialog').locator('.tm-sheet-stats')).toBeVisible();
  await expect(page.getByRole('dialog').locator('.tm-open-list')).toHaveCount(0);
  expect(asked).toBe(1);
});

test('a list that fails to load can be asked for again', async ({ page }) => {
  await mockApi(page, { ...VIEW, settings: { ...VIEW.settings, decklists: 'open' } });
  let asked = 0;
  await page.route(`**/api/tournaments/${CODE}/lists?*`, route => {
    asked += 1;
    return asked === 1 ? route.abort() : route.fulfill({ json: { list: { mode: 'paper', deck: '' } } });
  });
  await page.goto(`/t/${CODE}`);
  await page
    .locator('.tm-matches')
    .getByRole('button', { name: /Hedy Lamarr/ })
    .first()
    .click();
  const sheet = page.getByRole('dialog');
  await sheet.getByRole('button', { name: 'Try again' }).click();
  await expect(sheet).toContainText('Handed in on paper.');
  expect(asked).toBe(2);
});

/** The fixture's first open table of the latest round. */
const openTable = (view: TournamentView = VIEW) => {
  const match = view.tournament.pods[0]?.rounds.at(-1)?.matches.find(m => m.p2 !== null && m.outcome === 'pending');
  if (!match) {
    throw new Error('the fixture has no open table');
  }
  return match;
};

/** This device already knows the viewer as `key`, as a lookup leaves it. */
const knownAs = (page: Page, key: string) =>
  page.addInitScript(([code, me]) => localStorage.setItem(`cm-tournament-me:${code}`, me ?? ''), [CODE, key]);

test('a table given extra time says so on its player’s strip and in the pairings @mobile', async ({
  page,
  isMobile
}) => {
  const view = structuredClone(VIEW);
  const open = openTable(view);
  open.timeExtension = { seconds: 180, reason: '' };
  await knownAs(page, open.p1);
  await mockApi(page, view);
  await page.goto(`/t/${CODE}`);
  await expect(page.locator('.tm-you-extra')).toHaveText('+3 min');
  const row = page.locator('.tm-matches tbody tr.is-me');
  if (isMobile) {
    await expect(row.locator('.tm-table-extra')).toBeVisible();
    await expect(row.locator('.tm-table-extra')).toContainText('3 extra minutes');
  } else {
    await expect(row.locator('.tm-status-col .tm-extension')).toContainText('+3 min');
  }
});

test('a spectator puts Which player are you away for the event, and This is me goes quiet', async ({ page }) => {
  await mockApi(page);
  await page.goto(`/t/${CODE}`);
  await page.getByRole('button', { name: 'Just watching' }).click();
  const question = page.getByRole('heading', { name: 'Which player are you?' });
  await expect(question).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.tm-matches')).toBeVisible();
  await expect(question).toHaveCount(0);
  await page.locator('.tm-matches .tm-seat-link').first().click();
  await expect(page.getByRole('dialog').getByRole('button', { name: 'This is me' })).toHaveClass(/btn-ghost/);
});

test('on a phone the player’s table stays under the head once their strip scrolls away @mobileOnly', async ({
  page
}) => {
  const open = openTable();
  await knownAs(page, open.p1);
  await mockApi(page);
  await page.goto(`/t/${CODE}`);
  await page.addStyleTag({ content: 'body { padding-bottom: 3000px; }' });
  const pin = page.locator('.tm-you-pin');
  await expect(pin).toHaveCount(0);
  await page.evaluate(() => window.scrollTo(0, 1500));
  await expect(pin).toContainText(`Table ${open.table}`);
  await pin.click();
  await expect(pin).toHaveCount(0);
  await expect(page.locator('.tm-you')).toBeInViewport();
});

test('a player presses their answer again and confirms to take the report back, and no line promises agreeing reports count', async ({
  page
}) => {
  const open = openTable();
  const view: TournamentView = {
    ...VIEW,
    mode: 'swiss',
    settings: { ...VIEW.settings, playerReporting: true, agreedReportsSettle: true }
  };
  const round = view.tournament.pods[0]!.rounds.at(-1)!;
  const filed = (): TournamentView => ({
    ...view,
    reports: [
      {
        pod: view.tournament.pods[0]!.category,
        round: round.number,
        table: open.table,
        p1: open.p1,
        p2: open.p2!,
        by: open.p1,
        outcome: 'p1',
        at: Date.now()
      }
    ]
  });
  await page.addInitScript(
    ([code, me]) => {
      localStorage.setItem(`cm-tournament-me:${code}`, me ?? '');
      localStorage.setItem(`cm-tournament-report:${code}`, 'device-token-0000001');
      sessionStorage.setItem(`cm-tournament-player:${code}`, JSON.stringify({ lastName: 'Test' }));
    },
    [CODE, open.p1]
  );
  await mockApi(page, view);
  const bodies: { result?: string; withdraw?: boolean }[] = [];
  await page.route(`**/api/tournaments/${CODE}/report`, route => {
    const body = route.request().postDataJSON() as (typeof bodies)[number];
    bodies.push(body);
    return route.fulfill({ json: { key: open.p1, view: body.result ? filed() : view, reporter: true } });
  });
  await page.goto(`/t/${CODE}`);
  await page.getByRole('button', { name: 'Report result' }).click();
  await expect(page.locator('.tm-you-note')).toHaveCount(0);
  const won = page.getByRole('button', { name: 'I won', exact: true });
  await won.click();
  await expect(won).toHaveAttribute('aria-pressed', 'true');
  await won.click();
  await page.getByRole('group', { name: 'Take back' }).getByRole('button', { name: 'Take back' }).click();
  await expect.poll(() => bodies.at(-1)).toMatchObject({ withdraw: true });
  await expect(won).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.tm-you-status')).toHaveText('Not reported');
});
