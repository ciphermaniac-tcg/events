/**
 * What each page downloads: the code a visitor never uses stays off the page.
 * Chunk names are content hashes, so modules are found through the build's
 * manifest, or by a string only that module carries.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { expect, type Page, type Route } from '@playwright/test';
import { test } from './network-guard';
import { chunkOf } from './build-manifest';
import { deferred } from '../__utils__/deferred';

import { parseTdf } from '../../shared/tournament/tdf';
import {
  assignKeys,
  DEFAULT_SETTINGS,
  publicDecks,
  publicDivisions,
  publicTournament,
  type TournamentView
} from '../../shared/tournament/view';

const DIST = new URL('../../.cache/e2e-dist/', import.meta.url);
const CODE = 'WEIGHT';
const tdf = parseTdf(readFileSync(new URL('../fixtures/tdf/challenge-midevent.tdf', import.meta.url), 'utf8'));
const keys = assignKeys(tdf, {});
const VIEW: TournamentView = {
  code: CODE,
  mode: 'tom',
  version: 4,
  updatedAt: 0,
  tournament: publicTournament(tdf, keys),
  pending: [],
  reports: [],
  divisions: publicDivisions(tdf, keys, Date.UTC(2026, 9, 3)),
  decks: publicDecks({}, keys),
  settings: DEFAULT_SETTINGS,
  viewer: { role: null, me: null, via: null, signedIn: false }
};

/** A name from the past formats' archetype list, which only setup's format picker carries. */
const FORMAT_LIST = 'Dark Tyranitar';
/** What the TOM file reader says of a file that is not one, which no other module carries. */
const TDF_READER = 'Not a TOM tournament file';
const TDF_SOURCE = readFileSync(new URL('../fixtures/tdf/challenge-midevent.tdf', import.meta.url));

async function mockEvent(page: Page, view: TournamentView = VIEW) {
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/me') {
      return route.fulfill({ json: { user: null, providers: [] } });
    }
    return url.searchParams.has('since') ? route.fulfill({ status: 204 }) : route.fulfill({ json: view });
  });
}

/** Every URL the page asks for. */
function requests(page: Page): string[] {
  const urls: string[] = [];
  page.on('request', request => urls.push(request.url()));
  return urls;
}

/** The text of every script the page has downloaded when it is asked. */
function scripts(page: Page): () => Promise<string[]> {
  const texts: Promise<string>[] = [];
  page.on('response', response => {
    if (response.url().endsWith('.js')) {
      texts.push(response.text());
    }
  });
  return () => Promise.all(texts);
}

test('the build still carries the strings the checks below look for', () => {
  const assets = new URL('assets/', DIST);
  const texts = readdirSync(assets)
    .filter(name => name.endsWith('.js'))
    .map(name => readFileSync(new URL(name, assets), 'utf8'));
  expect(texts.some(text => text.includes(FORMAT_LIST))).toBe(true);
  expect(texts.some(text => text.includes(TDF_READER))).toBe(true);
});

test('the public page leaves out the format picker’s list of past formats', async ({ page }) => {
  await mockEvent(page);
  const loaded = scripts(page);
  await page.goto(`/t/${CODE}`);
  await expect(page.locator('.tm-matches tbody tr:not(.tm-group-row)')).toHaveCount(4);
  const texts = await loaded();
  expect(texts.length).toBeGreaterThan(0);
  expect(texts.some(text => text.includes(FORMAT_LIST))).toBe(false);
});

test('a page whose decks the icon map names all draws them without loading every Pokémon', async ({ page }) => {
  const players = tdf.players.slice(0, 4).map(player => player.id);
  const view = {
    ...VIEW,
    decks: publicDecks(Object.fromEntries(players.map(id => [id, 'Gardevoir ex'])), keys),
    settings: { ...DEFAULT_SETTINGS, deckVisibility: 'always' as const }
  };
  await mockEvent(page, view);
  await page.route('**/archetype-icons.json', route =>
    route.fulfill({ json: { 'Gardevoir ex': ['gardevoir', 'kirlia'] } })
  );
  await page.route('**/pokemon-sprites/**', route => route.fulfill({ status: 404 }));
  const asked = requests(page);
  await page.goto(`/t/${CODE}`);
  await expect(page.locator('.tm-deck[title="Gardevoir ex"] img').first()).toHaveAttribute('src', /\/gardevoir\.png$/);
  const species = chunkOf('shared/pokemon/species.ts');
  expect(asked.filter(url => url.endsWith(species))).toEqual([]);
  expect(asked.filter(url => url.endsWith('/archetype-icons.json'))).toHaveLength(1);
});

test('a page that draws no deck never reads the icon map', async ({ page }) => {
  await mockEvent(page);
  const asked = requests(page);
  await page.goto(`/t/${CODE}`);
  await expect(page.locator('.tm-matches tbody tr:not(.tm-group-row)')).toHaveCount(4);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  expect(asked.filter(url => url.includes('archetype-icons') || url.endsWith('/current.json'))).toEqual([]);
});

/** An organizer whose store may run events, with none yet. */
async function mockOrganizer(page: Page) {
  await page.route('**/api/**', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/me') {
      const store = { id: 'store-1', name: 'Test Games', leagueId: '1000001', status: 'active', role: 'manager' };
      return route.fulfill({
        json: { user: { id: 'organizer', name: 'Organizer', role: null, stores: [store] }, providers: [] }
      });
    }
    return route.fulfill({ json: { tournaments: [] } });
  });
  // The upload fallback, so the test supplies a file without an OS picker.
  await page.addInitScript(() => Object.defineProperty(window, 'showOpenFilePicker', { value: undefined }));
}

test('the home page loads the TOM file reader once a .tdf is picked, not before', async ({ page }) => {
  await mockOrganizer(page);
  const loaded = scripts(page);
  await page.goto('/');
  const file = page.locator('input[type="file"]');
  await expect(file).toBeAttached();
  expect((await loaded()).some(text => text.includes(TDF_READER))).toBe(false);
  await file.setInputFiles({ name: 'challenge.tdf', mimeType: 'text/xml', buffer: TDF_SOURCE });
  await expect(page.getByRole('button', { name: 'Create event' })).toBeVisible();
  expect((await loaded()).some(text => text.includes(TDF_READER))).toBe(true);
});

test('the signed-out home page leaves the TOM file reader out', async ({ page }) => {
  await page.route('**/api/**', route => route.fulfill({ json: { user: null, providers: ['google'] } }));
  const loaded = scripts(page);
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await page.waitForLoadState('networkidle');
  expect((await loaded()).some(text => text.includes(TDF_READER))).toBe(false);
});

test('the signed-out home page never asks for the dashboard’s code', async ({ page }) => {
  await page.route('**/api/**', route => route.fulfill({ json: { user: null, providers: ['google'] } }));
  const asked = requests(page);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Run an event', level: 1 })).toBeVisible();
  await page.waitForLoadState('networkidle');
  const files = ['Dashboard', 'Organizer'].map(file => chunkOf(`src/pages/tournaments/${file}.tsx`));
  expect(asked.filter(url => files.some(file => url.endsWith(file)))).toEqual([]);
});

test('a tab that was signed in asks for the dashboard while the session is on its way', async ({ page }) => {
  await mockOrganizer(page);
  await page.goto('/');
  await expect(page.locator('input[type="file"]')).toBeAttached();
  await page.route('**/api/me', () => undefined);
  const asked = requests(page);
  await page.reload({ waitUntil: 'commit' });
  for (const file of ['Dashboard', 'Organizer']) {
    await expect.poll(() => asked.some(url => url.endsWith(chunkOf(`src/pages/tournaments/${file}.tsx`)))).toBe(true);
  }
});

test('the tables wait for no player sheet, and a name tapped before its code has come opens once it has @mobile', async ({
  page
}) => {
  await mockEvent(page);
  const sheet = deferred<void>();
  await page.route(`**/${chunkOf('src/pages/tournaments/PlayerSheet.tsx')}`, async route => {
    await sheet.promise;
    await route.continue();
  });
  await page.goto(`/t/${CODE}`, { waitUntil: 'commit' });
  const rows = page.locator('.tm-matches tbody tr:not(.tm-group-row)');
  await expect(rows).toHaveCount(4);
  await rows.first().getByRole('button').first().click();
  await expect(rows).toHaveCount(4);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  sheet.resolve();
  await expect(page.getByRole('dialog')).toBeVisible();
});

test('a player sheet lost to the signal opens at a tap once the site answers', async ({ page }) => {
  await mockEvent(page);
  let offline = true;
  const drop = (route: Route) => (offline ? route.abort('connectionreset') : route.continue());
  await page.route(`**/${chunkOf('src/pages/tournaments/PlayerSheet.tsx')}`, drop);
  await page.route(url => url.pathname === '/', drop);
  let documents = 0;
  page.on('request', request => {
    documents += Number(request.isNavigationRequest());
  });
  await page.goto(`/t/${CODE}`);
  const name = page.locator('.tm-matches tbody tr:not(.tm-group-row)').first().getByRole('button').first();
  await name.click();
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  expect(documents).toBe(1);
  offline = false;
  // The browser may need the page again for it, which puts the sheet away: the next tap opens it.
  await expect(async () => {
    await name.click({ timeout: 1_000 });
    await expect(page.getByRole('dialog')).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
  expect(documents).toBeLessThanOrEqual(2);
});

test('a page draws every weight it sets from the one preloaded font file', async ({ page }) => {
  await mockEvent(page);
  const asked = requests(page);
  await page.goto(`/t/${CODE}`);
  await expect(page.locator('.tm-matches tbody tr:not(.tm-group-row)')).toHaveCount(4);
  await page.evaluate(() => document.fonts.ready);
  const weights = await page.evaluate(() =>
    [400, 500, 600, 700, 800].filter(weight => document.fonts.check(`${weight} 16px Inter`, 'Table'))
  );
  expect(weights).toEqual([400, 500, 600, 700, 800]);
  expect(asked.filter(url => url.endsWith('.woff2')).map(url => new URL(url).pathname)).toEqual([
    '/fonts/inter-latin.woff2'
  ]);
});

/** The stylesheet every page has. */
const sharedStyles = () => `**/${/assets\/\w+\.css/.exec(readFileSync(new URL('index.html', DIST), 'utf8'))?.[0]}`;

/** Opens a page with the shared code held back, as a slow connection does; the returned call lets it through. */
async function openHeld(page: Page, path: string): Promise<() => void> {
  const held = deferred<void>();
  const shell = [
    ...readFileSync(new URL('index.html', DIST), 'utf8').matchAll(/<link rel="modulepreload"[^>]*href="([^"]+)"/g)
  ];
  expect(shell.length).toBeGreaterThan(0);
  for (const [, file] of shell) {
    await page.route(`**${file}`, async route => {
      await held.promise;
      await route.continue();
    });
  }
  await page.goto(path, { waitUntil: 'commit' });
  return () => held.resolve();
}

test('an event page asks for its own code and the session beside the shared code, each once @mobile', async ({
  page
}) => {
  await mockEvent(page);
  const asked = requests(page);
  const release = await openHeld(page, `/t/${CODE}`);
  const times = (path: string) => asked.filter(url => new URL(url).pathname === path).length;
  const own = `/${chunkOf('src/pages/tournaments/PublicEvent.tsx')}`;
  await expect.poll(() => [times(own), times('/api/me')]).toEqual([1, 1]);
  // The head and the loading blocks stand before any code runs.
  await expect(page.locator('.site-head-name')).toBeVisible();
  await expect(page.locator('main .skeleton').first()).toBeVisible();
  release();
  await expect(page.locator('.tm-matches tbody tr:not(.tm-group-row)')).toHaveCount(4);
  await expect(page.locator('.site-head')).toHaveCount(1);
  await expect(page.locator('main')).toHaveCount(1);
  expect([times(own), times('/api/me')]).toEqual([1, 1]);
});

for (const { query, background } of [
  { query: 'screen=1', background: 'rgb(22, 22, 21)' },
  { query: 'stream=table&table=1', background: 'rgba(0, 0, 0, 0)' }
]) {
  test(`a page on air with ?${query} shows no head on its own background while its code loads`, async ({ page }) => {
    await mockEvent(page);
    await page.addInitScript(() => localStorage.setItem('cm:mode', 'dark'));
    const styles = deferred<void>();
    await page.route(sharedStyles(), async route => {
      await styles.promise;
      await route.continue();
    });
    const release = await openHeld(page, `/t/${CODE}?${query}`);
    const shown = () =>
      page.evaluate(() => {
        const { backgroundColor } = getComputedStyle(document.body);
        return [backgroundColor, document.querySelector('.site-head')?.getBoundingClientRect().height];
      });
    await expect(page.locator('main')).toBeAttached();
    expect(await shown()).toEqual([background, 0]);
    styles.resolve();
    await page.waitForFunction(() => document.querySelector<HTMLLinkElement>('link[data-sheet]')?.sheet);
    expect(await shown()).toEqual([background, 0]);
    release();
    await expect(page.locator('main')).not.toHaveAttribute('aria-busy');
  });
}

test('the first paint fits a narrow phone, says it is loading, and keeps the focus as the app takes over @mobile', async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await mockEvent(page);
  const release = await openHeld(page, `/t/${CODE}`);
  await expect(page.locator('main[aria-busy=true]')).toBeVisible();
  // Safari paints nothing while scripts load until the page holds a picture or 200 characters.
  await expect(page.locator('main svg.skeleton')).toHaveCount(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await page.locator('.site-head-name').focus();
  release();
  await expect(page.locator('.tm-matches tbody tr:not(.tm-group-row)')).toHaveCount(4);
  await expect(page.locator('.site-head-name')).toBeFocused();
});

/** Where the head and the loading blocks stand and how they are drawn. */
const drawn = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('body, .site-head, .site-head-row, .site-head-name img, main, .skeleton')].map(
      element => {
        const { x, y, width } = element.getBoundingClientRect();
        const { backgroundColor, borderBottom, borderRadius, paddingLeft, paddingTop } = getComputedStyle(element);
        return { x, y, width, backgroundColor, borderBottom, borderRadius, paddingLeft, paddingTop };
      }
    )
  );

for (const colorScheme of ['light', 'dark'] as const) {
  test(`the ${colorScheme} first paint waits for no stylesheet and matches it, and the app waits for it @mobile`, async ({
    page
  }) => {
    await page.emulateMedia({ colorScheme });
    await mockEvent(page);
    const styles = deferred<void>();
    await page.route('**/*.css', async route => {
      await styles.promise;
      await route.continue();
    });
    const release = await openHeld(page, `/t/${CODE}`);
    await expect(page.locator('main .skeleton').first()).toBeVisible();
    const before = await drawn(page);
    expect(before).toHaveLength(7);
    styles.resolve();
    await page.waitForFunction(() => document.querySelector<HTMLLinkElement>('link[data-sheet]')?.sheet);
    expect(await drawn(page)).toEqual(before);
    release();
    await expect(page.locator('.tm-matches tbody tr:not(.tm-group-row)')).toHaveCount(4);
  });
}

for (const { fate, comes } of [
  { fate: 'stalls', comes: true },
  { fate: 'fails', comes: false }
]) {
  test(`the app waits for its stylesheet, and draws without one that ${fate}`, async ({ page }) => {
    await mockEvent(page);
    const styles = deferred<void>();
    await page.route(sharedStyles(), async route => {
      if (comes) {
        await styles.promise;
        return route.continue();
      }
      return route.abort();
    });
    const loaded = page.waitForResponse(`**/${chunkOf('src/pages/tournaments/PublicEvent.tsx')}`);
    await page.goto(`/t/${CODE}`, { waitUntil: 'commit' });
    await loaded;
    await page.waitForTimeout(300);
    await expect(page.locator('.skip-link')).toHaveCount(0);
    await expect(page.locator('.tm-matches tbody tr:not(.tm-group-row)')).toHaveCount(4, { timeout: 15_000 });
    if (comes) {
      styles.resolve();
      await expect(page.locator('.skip-link')).toHaveCSS('position', 'absolute');
    }
  });
}

for (const { link, late } of [
  { link: 'quick', late: false },
  { link: 'slow', late: true }
]) {
  test(`on a ${link} connection the font and player sheet ${late ? 'wait for' : 'come beside'} the shared code`, async ({
    page
  }) => {
    await mockEvent(page);
    const asked = requests(page);
    if (late) {
      await page.route(`**/t/${CODE}`, async route => {
        await page.waitForTimeout(1600);
        await route.continue();
      });
    }
    const release = await openHeld(page, `/t/${CODE}`);
    await expect(page.locator('main .skeleton').first()).toBeVisible();
    const sheet = chunkOf('src/pages/tournaments/PlayerSheet.tsx');
    const times = () => ['.woff2', sheet].map(file => asked.filter(url => url.endsWith(file)).length);
    await expect.poll(() => asked.some(url => url.endsWith('/api/me'))).toBe(true);
    await page.waitForTimeout(200);
    expect(times()).toEqual(late ? [0, 0] : [1, 1]);
    release();
    await expect.poll(times).toEqual([1, 1]);
  });
}

test('a font the page is already fetching is not asked for again', async ({ page }) => {
  await mockEvent(page);
  // As Safari has it once the stylesheet is in.
  await page.addInitScript(() => Object.defineProperty(document.fonts, 'status', { value: 'loading' }));
  await page.route(`**/t/${CODE}`, async route => {
    await page.waitForTimeout(1600);
    await route.continue();
  });
  await page.goto(`/t/${CODE}`);
  await expect(page.locator('.tm-matches tbody tr:not(.tm-group-row)')).toHaveCount(4);
  await expect(page.locator('link[as=font]')).toHaveCount(0);
});
