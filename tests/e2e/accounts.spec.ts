/**
 * The player-account pages against mocked functions and mocked public
 * copies: History lists the account's events with the place and record read
 * from each event's copy, and a row opens to its rounds; a public profile
 * shows the same, read-only; Settings turns the profile on and points a POP
 * ID clash to feedback; and the event page knows a signed-in player by their
 * POP ID or their Claim, which they can undo. The events are the
 * hand-written mid-event .tdf fixture and Swiss events built with the shared
 * commands, run through the same public-view code the functions publish with.
 */

import { readFileSync } from 'node:fs';
import { expect, type Locator, type Page, type Route } from '@playwright/test';
import { test } from './network-guard';
import { holdRoute } from './held-route';

import type { AccountRole } from '../../shared/accounts/roles';
import type { HistoryEntry } from '../../shared/accounts/types';
import { type PlayerResult, reportedOutcome } from '../../shared/tournament/reports';
import { type Command } from '../../shared/tournament/commands';
import { emptyTournament } from '../../shared/tournament/create';
import { parseTdf } from '../../shared/tournament/tdf';
import type { Tournament } from '../../shared/tournament/types';
import {
  assignKeys,
  DEFAULT_SETTINGS,
  publicDecks,
  publicDivisions,
  publicTournament,
  type PublishedView,
  type TournamentSettings
} from '../../shared/tournament/view';
import { juniorsCutApart } from '../__utils__/divisionCuts';
import { commandRunner, freshContext } from '../__utils__/commands';

const CHALLENGE = parseTdf(readFileSync(new URL('../fixtures/tdf/challenge-midevent.tdf', import.meta.url), 'utf8'));
const CUP = juniorsCutApart();

/** An event's public copy, as the functions publish it. */
function copyOf(
  code: string,
  t: Tournament,
  event: { mode: 'swiss' | 'tom'; settings?: Partial<TournamentSettings>; decks?: Record<string, string> }
) {
  const keys = assignKeys(t, {});
  const view: PublishedView = {
    code,
    mode: event.mode,
    version: 3,
    updatedAt: 0,
    tournament: publicTournament(t, keys),
    pending: [],
    reports: [],
    divisions: publicDivisions(t, keys, Date.UTC(2026, 9, 3)),
    decks: publicDecks(event.decks ?? {}, keys),
    settings: { ...DEFAULT_SETTINGS, ...event.settings }
  };
  return { view, keys };
}

const LIVE = copyOf('LIVE01', CHALLENGE, {
  mode: 'tom',
  decks: { '7200001': 'Gardevoir ex', '7200002': 'Dragapult ex' },
  settings: { deckVisibility: 'always', format: 'Standard' }
});
const DONE = copyOf('CUP001', CUP, { mode: 'swiss', settings: { finished: true } });
const juniorChampion = CUP.pods[0]?.rounds.at(-1)?.matches[0]?.p1 ?? '';

const ENTRIES: HistoryEntry[] = [
  {
    code: 'LIVE01',
    key: LIVE.keys['7200001'] ?? '',
    name: 'Fixture Challenge & Friends',
    startDate: '10/03/2026',
    startsAt: '',
    format: 'Standard',
    mode: 'tom',
    status: 'live',
    version: 1
  },
  {
    code: 'GONE01',
    key: '42',
    name: 'An event whose copy lost the player',
    startDate: '09/20/2026',
    startsAt: '',
    format: 'Standard',
    mode: 'swiss',
    status: 'finished',
    version: 1
  },
  {
    code: 'CUP001',
    key: DONE.keys[juniorChampion] ?? '',
    name: 'Fixture Cup',
    startDate: '09/12/2026',
    startsAt: '',
    format: 'Standard',
    mode: 'swiss',
    status: 'finished',
    version: 1
  }
];

const ME = {
  id: 'acct-1',
  name: 'Mary Jackson',
  handle: 'mary',
  avatar: null,
  popId: '7200001' as string | null,
  firstName: 'Mary',
  lastName: 'Jackson',
  birthDate: '02/27/1995',
  role: null as AccountRole | null,
  publicProfile: false,
  profileName: 'real' as 'real' | 'handle',
  providers: ['google'],
  stores: []
};

const COPIES: Record<string, PublishedView> = {
  LIVE01: LIVE.view,
  CUP001: DONE.view,
  GONE01: { ...DONE.view, code: 'GONE01' }
};

/** The events' public copies on the data origin; the ones read are counted by code. */
async function publishCopies(page: Page) {
  const read: string[] = [];
  await page.route('**/tournaments/v1/*.json', (route: Route) => {
    const code = /(\w+)\.json$/.exec(route.request().url())?.[1] ?? '';
    read.push(code);
    const copy = COPIES[code];
    return copy
      ? route.fulfill({ json: copy, headers: { 'access-control-allow-origin': '*' } })
      : route.fulfill({ status: 404, body: 'missing', headers: { 'access-control-allow-origin': '*' } });
  });
  return read;
}

async function mockAccount(page: Page, user: typeof ME | null = ME) {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/**', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/me') {
      return route.fulfill({ json: { user, providers: ['google', 'discord'] } });
    }
    if (pathname === '/api/history') {
      return user
        ? route.fulfill({ json: { entries: ENTRIES } })
        : route.fulfill({ status: 401, json: { error: 'Sign in first' } });
    }
    return route.fulfill({ status: 404, json: { error: 'Not found' } });
  });
  return errors;
}

test('History lists the account’s events with place and record from each copy, and opens one to its rounds @mobile', async ({
  page
}) => {
  const errors = await mockAccount(page);
  const read = await publishCopies(page);
  await page.goto('/history');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('History');
  const rows = page.locator('.tm-hist tbody tr.is-link');
  // The copy with no player under the entry's key leaves no row.
  await expect(rows).toHaveCount(2);
  const live = rows.filter({ hasText: 'Fixture Challenge & Friends' });
  await expect(live.locator('.tm-flag')).toHaveText('In progress');
  await expect(live.locator('.tm-hist-place')).toHaveText('1st');
  await expect(live.locator('.tm-hist-record')).toHaveText('1-0-0');
  await expect(live.locator('.tm-hist-sub')).toContainText('Standard · Masters');
  const cup = rows.filter({ hasText: 'Fixture Cup' });
  await expect(cup.locator('.tm-hist-place')).toHaveText('1st');
  await expect(cup.locator('.tm-hist-sub')).toContainText('Juniors');
  await cup.getByRole('button', { name: 'Show rounds' }).click();
  const rounds = page.locator('.tm-hist-rounds li');
  await expect(rounds).toHaveCount(5);
  await expect(rounds.nth(3)).toContainText('Semifinals');
  await expect(rounds.nth(4)).toContainText('Final');
  await expect(page.getByRole('link', { name: 'Event page' })).toHaveAttribute('href', '/t/CUP001');
  await cup.getByRole('button', { name: 'Hide rounds' }).click();
  await expect(rounds).toHaveCount(0);
  await live.click();
  await expect(rounds.first()).toContainText('Dorothy Vaughan');
  await expect(rounds.nth(1)).toContainText('In progress');
  expect([...new Set(read)].sort()).toEqual(['CUP001', 'GONE01', 'LIVE01']);
  expect(errors).toEqual([]);
});

test('on a 320px phone an opponent’s name in History’s rounds wraps rather than losing its end @mobileOnly', async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await mockAccount(page);
  await publishCopies(page);
  await page.goto('/history');
  await page.locator('.tm-hist tbody tr.is-link').filter({ hasText: 'Fixture Challenge & Friends' }).click();
  const name = page.locator('.tm-hist-rounds .tm-hist-opp .tm-name').first();
  await expect(name).toHaveText('Dorothy Vaughan');
  expect(await name.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
});

test('a History row a touch screen leaves under the finger is not tinted as if chosen @mobileOnly', async ({
  page
}) => {
  await mockAccount(page);
  await publishCopies(page);
  await page.goto('/history');
  const row = page.locator('.tm-hist tbody tr.is-link').filter({ hasText: 'Fixture Cup' });
  await row.tap();
  await row.tap();
  await expect(page.locator('.tm-hist-rounds li')).toHaveCount(0);
  // A phone keeps :hover on what was last tapped; stand in for that with the pointer.
  await row.hover();
  await expect(row).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
});

test('on a phone held sideways a long event name gives way before its In progress', async ({ page }) => {
  await page.setViewportSize({ width: 667, height: 375 });
  await mockAccount(page);
  await publishCopies(page);
  const long = ENTRIES.map(e => (e.code === 'LIVE01' ? { ...e, name: `${e.name} — November Championship Series` } : e));
  await page.route('**/api/history', route => route.fulfill({ json: { entries: long } }));
  await page.goto('/history');
  const name = page.locator('.tm-hist tbody tr.is-link .tm-hist-name').filter({ hasText: 'November' });
  const flag = name.locator('.tm-flag');
  await expect(flag).toHaveText('In progress');
  const [shown, edge] = await Promise.all([flag.boundingBox(), name.boundingBox()]);
  expect((shown?.x ?? 0) + (shown?.width ?? 0)).toBeLessThanOrEqual((edge?.x ?? 0) + (edge?.width ?? 0) + 1);
});

test('on a laptop History wraps a long event name rather than losing its end', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await mockAccount(page);
  await publishCopies(page);
  const long = ENTRIES.map(e => (e.code === 'LIVE01' ? { ...e, name: `${e.name} — November Championship Series` } : e));
  await page.route('**/api/history', route => route.fulfill({ json: { entries: long } }));
  await page.goto('/history');
  const name = page.locator('.tm-hist tbody tr.is-link .tm-hist-name').filter({ hasText: 'November' });
  await expect(name).toContainText('November Championship Series');
  expect(await name.evaluate(el => [...el.querySelectorAll('*'), el].every(n => n.scrollWidth <= n.clientWidth))).toBe(
    true
  );
  const flag = name.locator('.tm-flag');
  const [shown, edge] = await Promise.all([flag.boundingBox(), name.boundingBox()]);
  expect((shown?.x ?? 0) + (shown?.width ?? 0)).toBeLessThanOrEqual((edge?.x ?? 0) + (edge?.width ?? 0) + 1);
});

test('on a phone held sideways History gives an event’s name the room a deck’s name took', async ({ page }) => {
  await page.setViewportSize({ width: 667, height: 375 });
  await mockAccount(page);
  await publishCopies(page);
  await page.goto('/history');
  const row = page.locator('.tm-hist tbody tr.is-link').first();
  await expect(row.locator('.tm-hist-deck .arche-icon').first()).toBeVisible();
  await expect(row.locator('.tm-hist-deck-name')).toBeHidden();
  const [event, deck] = await Promise.all([
    row.locator('.tm-hist-event').boundingBox(),
    row.locator('.tm-hist-deck').boundingBox()
  ]);
  expect(event?.width ?? 0).toBeGreaterThan(280);
  expect(deck?.width ?? 0).toBeLessThanOrEqual(72);
});

test('History’s last event meets the box’s edge without a second rule, opened or not', async ({ page }) => {
  await mockAccount(page);
  await publishCopies(page);
  await page.goto('/history');
  const last = page.locator('.tm-hist tbody tr').last();
  const rule = () =>
    last
      .locator('td')
      .first()
      .evaluate(td => getComputedStyle(td).borderBottomWidth);
  await expect(last).toBeVisible();
  expect(await rule()).toBe('0px');
  await last.click();
  await expect(page.locator('.tm-hist tbody tr.row-expansion')).toBeVisible();
  expect(await rule()).toBe('0px');
});

test('on a laptop History shows a two-Pokémon deck’s whole name', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mockAccount(page);
  await publishCopies(page);
  const long = copyOf('LIVE01', CHALLENGE, {
    mode: 'tom',
    decks: { '7200001': 'Raging Bolt ex Ogerpon ex' },
    settings: { deckVisibility: 'always', format: 'Standard' }
  });
  await page.route('**/tournaments/v1/LIVE01.json', route =>
    route.fulfill({ json: long.view, headers: { 'access-control-allow-origin': '*' } })
  );
  await page.goto('/history');
  const deck = page.locator('.tm-hist tbody tr.is-link .tm-hist-deck-name').first();
  await expect(deck).toHaveText('Raging Bolt ex Ogerpon ex');
  expect(await deck.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test('a reload of a signed-in tab draws History before the session is read again, and gives way when it reads signed out', async ({
  page
}) => {
  await mockAccount(page);
  await publishCopies(page);
  await page.goto('/history');
  const rows = page.locator('.tm-hist tbody tr.is-link');
  await expect(rows).toHaveCount(2);
  let answer = () => {};
  await page.route('**/api/me', route => {
    answer = () => void route.fulfill({ json: { user: null, providers: ['google'] } });
  });
  await page.reload();
  await expect(rows).toHaveCount(2);
  answer();
  await expect(page.getByRole('link', { name: 'Sign in with Google' })).toBeVisible();
  await expect(rows).toHaveCount(0);
});

test('an event’s link rested on reads the event ahead of the click, and the page takes that read', async ({ page }) => {
  await mockAccount(page);
  const read = await publishCopies(page);
  await page.goto('/history');
  const cup = page.locator('.tm-hist tbody tr.is-link').filter({ hasText: 'Fixture Cup' });
  await cup.getByRole('button', { name: 'Show rounds' }).click();
  const link = page.getByRole('link', { name: 'Event page' });
  const before = read.filter(code => code === 'CUP001').length;
  await link.hover();
  await expect.poll(() => read.filter(code => code === 'CUP001').length).toBe(before + 1);
  await link.click();
  await expect(page).toHaveURL(/\/t\/CUP001$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Apart');
  expect(read.filter(code => code === 'CUP001').length).toBe(before + 1);
});

test('the Place head fits its column on a 320px phone, at History’s type and the dashboard’s larger one @mobileOnly', async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  // Spanish's "Puesto" is the longest of the heads.
  await mockAccount(page);
  await publishCopies(page);
  for (const path of ['/history?lang=es', '/?tab=playing&lang=es']) {
    await page.goto(path);
    const head = page.locator('.tm-hist th.tm-hist-place').first();
    await expect(head).toHaveText('Puesto');
    const spill = await head.evaluate(th => {
      const text = document.createRange();
      text.selectNodeContents(th);
      const style = getComputedStyle(th);
      return (
        text.getBoundingClientRect().width -
        (th.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight))
      );
    });
    expect(spill).toBeLessThanOrEqual(1);
  }
});

test('History signed out offers sign-in, and asks for no History', async ({ page }) => {
  let asked = false;
  await mockAccount(page, null);
  page.on('request', request => {
    asked ||= new URL(request.url()).pathname === '/api/history';
  });
  await page.goto('/history');
  await expect(page.getByRole('link', { name: 'Sign in with Google' })).toHaveAttribute('href', /next=%2Fhistory/);
  expect(asked).toBe(false);
});

test('History and Settings lead back to the dashboard, History to its Playing tab; signed out there is no way back @mobile', async ({
  page
}) => {
  await mockAccount(page);
  await publishCopies(page);
  const trail = page.getByRole('navigation', { name: 'Breadcrumb' });
  await page.goto('/history');
  await expect(trail.getByRole('link', { name: 'Your events' })).toHaveAttribute('href', '/?tab=playing');
  await expect(trail.locator('[aria-current="page"]')).toHaveText('History');
  await page.goto('/settings');
  await expect(trail.getByRole('link', { name: 'Your events' })).toHaveAttribute('href', '/');
  await expect(trail.locator('[aria-current="page"]')).toHaveText('Settings');
  await page.unrouteAll();
  await mockAccount(page, null);
  await page.goto('/history');
  await expect(page.getByRole('link', { name: 'Sign in with Google' })).toBeVisible();
  await expect(trail).toHaveCount(0);
});

test('History with no events says so', async ({ page }) => {
  await page.route('**/api/**', route => {
    const { pathname } = new URL(route.request().url());
    return pathname === '/api/me'
      ? route.fulfill({ json: { user: ME, providers: [] } })
      : route.fulfill({ json: { entries: [] } });
  });
  await page.goto('/history');
  await expect(page.locator('.tm-empty')).toHaveText('No events yet.');
});

test('a public profile shows the name and History read-only, and an unknown address is not found @mobile', async ({
  page
}) => {
  const errors = await mockAccount(page, null);
  await publishCopies(page);
  await page.route('**/api/profiles/**', route => {
    const handle = new URL(route.request().url()).pathname.split('/').pop();
    return handle === 'mary.j'
      ? route.fulfill({ json: { name: 'Mary Jackson', handle: 'mary.j', avatar: null, entries: ENTRIES } })
      : route.fulfill({ status: 404, json: { error: 'No such profile' } });
  });
  await page.goto('/u/Mary.J');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Mary Jackson');
  const rows = page.locator('.tm-hist tbody tr.is-link');
  await expect(rows).toHaveCount(2);
  // A player who never organized has no tabs: nothing leads to an empty one.
  await expect(page.locator('.tm-profile-hero .tm-status')).toHaveText('@mary.j');
  await expect(page.getByRole('tab')).toHaveCount(0);
  await expect(rows.first().locator('.tm-hist-place')).toHaveText('1st');
  await expect(page.locator('main').getByRole('button', { name: /Sign in|Save|Remove/ })).toHaveCount(0);
  await page.goto('/u/nobody');
  await expect(page.getByRole('heading', { name: /not found/ })).toBeVisible();
  expect(errors).toEqual([]);
});

test('a profile’s badges fit one line and move into overflow before wrapping @mobile', async ({ page }) => {
  const errors = await mockAccount(page, null);
  await publishCopies(page);
  const badges = [
    { key: 'creator' },
    { key: 'beta' },
    { key: 'played', count: 25, tier: 3 },
    { key: 'won', count: 1, tier: 1 },
    { key: 'organized', count: 12, tier: 2 },
    { key: 'staffed', count: 2, tier: 1 },
    { key: 'traveler', count: 4, tier: 1 },
    { key: 'bug', count: 1, tier: 1 }
  ];
  await page.route('**/api/profiles/**', route =>
    route.fulfill({ json: { name: 'Mary Jackson', handle: 'mary.j', avatar: null, entries: ENTRIES, badges } })
  );
  await page.goto('/u/mary.j');
  const row = page.locator('.tm-profile-hero .tm-badges');
  await expect(row.locator('.tm-badge')).toHaveCount(8);
  await expect(row.locator('.tm-badge-rule')).toHaveCount(1);
  const played = row.getByRole('button', { name: 'Played 25 events' });
  if (test.info().project.name === 'mobile') {
    // A 28px badge still takes a 44px tap: a finger 7px above it lands on it.
    const reached = await played.evaluate(badge => {
      const box = badge.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top - 7);
      return Boolean(hit && badge.contains(hit));
    });
    expect(reached).toBe(true);
  }
  await played.click();
  await expect(played.getByRole('tooltip')).toBeVisible();
  await row.evaluate(element => {
    element.style.width = '225px';
  });
  await expect(row.locator('.tm-badge')).toHaveCount(6);
  const more = row.getByRole('button', { name: '2 more badges' });
  await expect(more).toHaveText('+2');
  await more.click();
  await expect(row.locator('.tm-badge-list li')).toHaveText(['Played in 4 cities', '1 accepted issue']);
  await page.keyboard.press('Escape');
  await expect(row.locator('.tm-badge-list')).toHaveCount(0);
  await expect(more).toBeFocused();
  // From the keyboard the list takes focus, so it is read out, and closes once focus moves on past the button.
  await page.keyboard.press('Enter');
  await expect(row.getByRole('list')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(more).toBeFocused();
  await expect(row.locator('.tm-badge-list')).toBeVisible();
  await page.keyboard.press('Shift+Tab');
  await expect(row.locator('.tm-badge-list')).toHaveCount(0);
  await row.evaluate(element => {
    element.style.width = '300px';
  });
  await expect(row.locator('.tm-badge')).toHaveCount(8);
  await expect(row.locator('.tm-badge-more')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('profile tabs show organizer activity and icon-only social links @mobile', async ({ page }) => {
  const errors = await mockAccount(page, null);
  await publishCopies(page);
  await page.route('**/api/profiles/**', route =>
    route.fulfill({
      json: {
        name: 'Mary Jackson',
        handle: 'mary.j',
        avatar: null,
        entries: ENTRIES,
        pins: ['CUP001'],
        links: {
          ciphermaniac: 'https://ciphermaniac.com/players/45677',
          facebook: 'https://facebook.com/mary',
          instagram: 'https://instagram.com/mary',
          twitter: 'https://x.com/mary',
          metafy: 'https://metafy.gg/@mary'
        },
        activity: [
          {
            code: 'HOST01',
            name: 'Hosted Cup',
            startDate: '10/03/2026',
            startsAt: '',
            format: 'Standard',
            status: 'finished',
            role: 'organized',
            store: { id: 'store-1', name: 'Fixture Games' }
          }
        ]
      }
    })
  );
  await page.goto('/u/mary.j');
  await expect(page.getByRole('region', { name: 'Pinned results' })).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: 'Profile links' }).locator('.tm-social-icon')).toHaveCount(5);
  await expect(page.getByRole('link', { name: 'Metafy', exact: true })).toHaveAttribute(
    'href',
    'https://metafy.gg/@mary'
  );
  await expect(page.getByRole('navigation', { name: 'Profile links' }).locator('a')).toHaveText(['', '', '', '', '']);
  const masks = await page
    .locator('.tm-social-icon')
    .evaluateAll(elements => elements.map(element => getComputedStyle(element).maskImage));
  expect(masks[0]).toContain('/logo.svg');
  expect(masks.slice(1).every(mask => mask.includes('/img/socials/'))).toBe(true);
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const urls = [
          '/logo.svg',
          '/img/socials/facebook.svg',
          '/img/socials/instagram.svg',
          '/img/socials/twitter.svg',
          '/img/socials/metafy.svg'
        ];
        return Promise.all(urls.map(async url => (await fetch(url)).ok));
      })
    )
    .toEqual([true, true, true, true, true]);
  await expect(page.locator('.tm-profile-hero .tm-status')).toHaveText('@mary.j');
  await page.getByRole('tab', { name: 'Organizing' }).click();
  await expect(page.getByRole('tabpanel', { name: 'Organizing' })).toContainText('Hosted Cup');
  await expect(page.getByRole('link', { name: 'Hosted Cup' })).toHaveAttribute('href', '/t/HOST01');
  await expect(page.getByRole('link', { name: 'Fixture Games' })).toHaveAttribute('href', '/stores/store-1');
  await expect(page.getByRole('button', { name: /^Pin |^Unpin |^Move / })).toHaveCount(0);
  await page.getByRole('tab', { name: /Playing/ }).click();
  await expect(page.getByRole('tabpanel', { name: 'Playing' })).toContainText('Fixture Cup');
  expect(errors).toEqual([]);
});

test('owners see read-only history without pin controls, including responses cached before pinning was removed @mobile', async ({
  page
}) => {
  const errors = await mockAccount(page);
  await publishCopies(page);
  await page.route('**/api/profiles/**', route =>
    route.fulfill({ json: { name: ME.name, handle: ME.handle, avatar: null, entries: ENTRIES, pins: ['CUP001'] } })
  );
  await page.goto('/u/mary');
  await expect(page.getByRole('link', { name: 'Edit links' })).toHaveCount(0);
  await expect(page.getByRole('tab')).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Pinned results' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Pin |^Unpin |^Move / })).toHaveCount(0);
  await expect(page.locator('.tm-hist tbody tr.is-link')).toHaveCount(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});

test('profile link settings validate platform URLs and persist Metafy and cleared links @mobile', async ({ page }) => {
  const errors = await mockAccount(page);
  let links = { facebook: 'https://facebook.com/mary' } as Record<string, string>;
  await page.route('**/api/me/profile', route => {
    if (route.request().method() === 'PUT') {
      ({ links } = route.request().postDataJSON() as { links: Record<string, string> });
    }
    return route.fulfill({ json: { links } });
  });
  await page.goto('/settings?section=links');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Profile links');
  await page.getByRole('textbox', { name: 'Metafy' }).fill('https://evil.test/@mary');
  await page.getByRole('button', { name: 'Save links' }).click();
  await expect(page.getByRole('textbox', { name: 'Metafy' })).toHaveAttribute('aria-invalid', 'true');
  await page.getByRole('textbox', { name: 'Metafy' }).fill('https://metafy.gg/@mary');
  await page.getByRole('textbox', { name: 'Facebook' }).fill('');
  await page.getByRole('button', { name: 'Save links' }).click();
  await expect(page.getByRole('status')).toHaveText('Saved');
  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Metafy' })).toHaveValue('https://metafy.gg/@mary');
  await expect(page.getByRole('textbox', { name: 'Facebook' })).toHaveValue('');
  expect(errors).toEqual([]);
});

/** Settings against a mocked account, recording what the page sends. */
async function mockSettings(page: Page, user: typeof ME) {
  const sent: { method: string; path: string; body: unknown }[] = [];
  let current = user;
  await page.route('**/api/**', route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const body = request.postDataJSON() as Record<string, unknown> | null;
    sent.push({ method: request.method(), path: pathname, body });
    if (pathname === '/api/me' && request.method() === 'PATCH') {
      if (body?.handle === 'taken') {
        return route.fulfill({ status: 409, json: { error: 'That username is taken' } });
      }
      current = { ...current, ...body };
      // A username's answer is the account as its request read it: the one the page opened with.
      return route.fulfill({ json: { user: body && 'handle' in body ? { ...user, ...body } : current } });
    }
    if (pathname === '/api/me' && request.method() === 'PUT') {
      return route.fulfill({
        status: 409,
        json: { error: 'This Player ID is on another account.', popIdTaken: true }
      });
    }
    if (pathname === '/api/history') {
      return route.fulfill({ json: { entries: [] } });
    }
    return route.fulfill({ json: { user: current, providers: ['google', 'discord'] } });
  });
  return sent;
}

test('Settings: the public profile switch shows its link, and a Player ID clash points to feedback under the field @mobile', async ({
  page
}) => {
  const sent = await mockSettings(page, ME);
  await page.goto('/settings?section=history');
  await expect(page.getByRole('link', { name: 'View history' })).toHaveAttribute('href', '/history');
  await expect(page.getByRole('link', { name: 'Admin' })).toHaveCount(0);
  const profile = page.getByRole('radiogroup', { name: 'Public profile' });
  await expect(page.getByRole('radiogroup', { name: 'Name shown' })).toHaveCount(0);
  await profile.getByRole('radio', { name: 'Enabled' }).click();
  await expect(page.getByRole('link', { name: /\/u\/mary$/ })).toHaveAttribute('href', '/u/mary');
  await expect(page.getByRole('button', { name: 'Copy' })).toBeVisible();
  expect(sent.find(s => s.method === 'PATCH')?.body).toEqual({ publicProfile: true });
  const shown = page.getByRole('radiogroup', { name: 'Name shown' });
  await expect(shown.getByRole('radio', { name: 'Real name' })).toHaveAttribute('aria-checked', 'true');
  await shown.getByRole('radio', { name: 'Username' }).click();
  await expect(shown.getByRole('radio', { name: 'Username' })).toHaveAttribute('aria-checked', 'true');
  expect(sent.filter(s => s.method === 'PATCH').at(-1)?.body).toEqual({ profileName: 'handle' });
  await profile.getByRole('radio', { name: 'Disabled' }).click();
  await expect(page.getByRole('button', { name: 'Copy' })).toHaveCount(0);
  await page.getByRole('navigation', { name: 'Settings' }).getByRole('link', { name: 'Player profile' }).click();
  await page.getByRole('button', { name: 'Save profile' }).click();
  // The clash is the Player ID's, so it sits under that field, with the way to have it settled.
  const id = page.getByRole('textbox', { name: 'Player ID' });
  await expect(id).toBeFocused();
  await expect(id).toHaveAttribute('aria-invalid', 'true');
  await expect(id).toHaveAccessibleDescription(/This Player ID is on another account\./);
  await expect(page.locator('#settings-pop-error').getByRole('link', { name: 'Contact us' })).toHaveAttribute(
    'href',
    'https://ciphermaniac.com/feedback'
  );
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('Settings opens on the player profile, keeps its section in the address, and its edits across sections @mobile', async ({
  page
}) => {
  await mockSettings(page, ME);
  await page.goto('/settings');
  const nav = page.getByRole('navigation', { name: 'Settings' });
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Player profile');
  await expect(nav.getByRole('link', { name: 'Player profile' })).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.tm-settings-who')).toContainText('@mary');
  await page.getByLabel('First name').fill('Marianne');
  await nav.getByRole('link', { name: 'Username' }).click();
  await expect(page).toHaveURL(/section=username/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Username');
  await nav.getByRole('link', { name: 'Player profile' }).click();
  await expect(page.getByLabel('First name')).toHaveValue('Marianne');
});

test('the first Tab on Settings reaches the skip link, with a later section open', async ({ page }) => {
  await mockSettings(page, ME);
  await page.goto('/settings?section=data');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Your data');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused();
});

test('the player profile draws one rule above Save, not two', async ({ page }) => {
  await mockSettings(page, ME);
  await page.goto('/settings');
  const width = (sel: string, side: 'Top' | 'Bottom') =>
    page.locator(sel).evaluate((el, s) => getComputedStyle(el)[`border${s}Width`], side);
  await expect(page.locator('.tm-profile-bar')).toBeVisible();
  expect(await width('.tm-profile-bar', 'Bottom')).toBe('0px');
  expect(await width('.tm-profile-bar + .tm-set-foot', 'Top')).toBe('1px');
});

/** How far the open item of a side nav’s phone tab row runs past the row's edges, 0 when it shows whole. */
const navSpill = (nav: Locator) =>
  nav.evaluate(row => {
    const strip = row.getBoundingClientRect();
    const open = row.querySelector('[aria-current="page"]')!.getBoundingClientRect();
    return Math.max(0, strip.left - open.left, open.right - strip.right);
  });

test('Settings opened at a section on a phone shows that section’s tab whole in its tab row @mobileOnly', async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await mockSettings(page, ME);
  await page.goto('/settings?section=data');
  const nav = page.getByRole('navigation', { name: 'Settings' });
  await expect(nav.getByRole('link', { name: 'Your data' })).toHaveAttribute('aria-current', 'page');
  expect(await navSpill(nav)).toBe(0);
});

test('on a 320px phone, a long French Sign out leaves a long name and handle their room @mobileOnly', async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await mockSettings(page, { ...ME, name: 'Maximiliano Hernández-Villanueva', handle: 'maximiliano_hv' });
  await page.goto('/settings?lang=fr');
  await expect(page.getByRole('button', { name: 'Se déconnecter' })).toBeVisible();
  for (const line of [page.locator('.tm-settings-name'), page.locator('.tm-settings-handle')]) {
    expect(await line.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  // Each word of the name stays whole: two lines at most, never one per syllable.
  const name = page.locator('.tm-settings-name');
  expect(
    await name.evaluate(el => el.getBoundingClientRect().height <= 2.5 * parseFloat(getComputedStyle(el).lineHeight))
  ).toBe(true);
});

test('Settings: a profile save that is refused names each problem on its field and moves focus to the first', async ({
  page
}) => {
  await mockSettings(page, ME);
  await page.goto('/settings');
  const first = page.getByLabel('First name');
  const year = page.getByLabel('Birth year');
  await expect(first).not.toHaveAttribute('aria-invalid');
  await first.fill('');
  await year.fill('19');
  await page.getByRole('button', { name: 'Save profile' }).click();
  await expect(first).toBeFocused();
  await expect(first).toHaveAttribute('aria-invalid', 'true');
  await expect(first).toHaveAccessibleDescription('Required');
  await expect(year).toHaveAttribute('aria-invalid', 'true');
  await expect(year).toHaveAccessibleDescription('Enter a four-digit year');
  await expect(page.getByLabel('Last name')).not.toHaveAttribute('aria-invalid');
});

test('Settings: the username is checked as it is typed, saved lowercased, and refused when taken @mobile', async ({
  page
}) => {
  const sent = await mockSettings(page, ME);
  await page.goto('/settings?section=username');
  const input = page.getByRole('textbox', { name: 'Username' });
  const save = page.getByRole('button', { name: 'Save username' });
  await expect(input).toHaveValue('mary');
  await expect(save).toBeDisabled();
  await input.fill('mary..j');
  await expect(page.getByRole('alert')).toHaveText('Put a letter or number between separators');
  await expect(save).toBeDisabled();
  await input.fill('taken');
  await save.click();
  await expect(page.getByRole('alert')).toHaveText('That username is taken');
  const nav = page.getByRole('navigation', { name: 'Settings' });
  await nav.getByRole('link', { name: 'History' }).click();
  await page.getByRole('radiogroup', { name: 'Public profile' }).getByRole('radio', { name: 'Enabled' }).click();
  await nav.getByRole('link', { name: 'Username' }).click();
  await input.fill('Mary.J');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await save.click();
  await expect(page.getByRole('status')).toHaveText('Saved');
  expect(sent.filter(s => s.method === 'PATCH').at(-1)?.body).toEqual({ handle: 'mary.j' });
  await nav.getByRole('link', { name: 'History' }).click();
  await expect(page.getByRole('link', { name: /\/u\/mary\.j$/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Copy' })).toBeVisible();
});

test('Settings: a save shows it is on its way, and a switch the server refuses goes back with the reason', async ({
  page
}) => {
  await mockSettings(page, ME);
  await page.goto('/settings?section=username');
  const save = page.getByRole('button', { name: 'Save username' });
  const username = await holdRoute(page, '**/api/me', 'PATCH');
  await page.getByRole('textbox', { name: 'Username' }).fill('mary.j');
  await save.press('Enter');
  await expect(save).toBeDisabled();
  await expect(save).toBeFocused();
  username.release();
  await expect(page.getByRole('status')).toHaveText('Saved');
  expect(username.asks()).toBe(1);
  await page.route('**/api/me', route => route.fulfill({ status: 503, json: { error: 'Try again later' } }));
  const refused = await holdRoute(page, '**/api/me', 'PATCH');
  await page.getByRole('navigation', { name: 'Settings' }).getByRole('link', { name: 'History' }).click();
  const profile = page.getByRole('radiogroup', { name: 'Public profile' });
  await profile.getByRole('radio', { name: 'Enabled' }).click();
  await expect(profile.getByRole('radio', { name: 'Enabled' })).toHaveAttribute('aria-checked', 'true');
  // Nothing says the profile is public until the server has it.
  await expect(page.getByRole('button', { name: 'Copy' })).toHaveCount(0);
  await profile.getByRole('radio', { name: 'Disabled' }).click();
  expect(refused.asks()).toBe(1);
  refused.release();
  await expect(page.getByRole('alert')).toHaveText('Try again later');
  await expect(profile.getByRole('radio', { name: 'Disabled' })).toHaveAttribute('aria-checked', 'true');
  // One at a time: the second press waited for the first one's answer.
  expect(refused.asks()).toBe(2);
});

test('Settings: one profile switch pressed while the other is being saved is saved too', async ({ page }) => {
  const sent = await mockSettings(page, { ...ME, publicProfile: true });
  const held = await holdRoute(page, '**/api/me', 'PATCH');
  await page.goto('/settings?section=history');
  const profile = page.getByRole('radiogroup', { name: 'Public profile' });
  const shown = page.getByRole('radiogroup', { name: 'Name shown' });
  await shown.getByRole('radio', { name: 'Username' }).click();
  await expect.poll(held.asks).toBe(1);
  await profile.getByRole('radio', { name: 'Disabled' }).click();
  await expect(profile.getByRole('radio', { name: 'Disabled' })).toHaveAttribute('aria-checked', 'true');
  held.release();
  await expect(shown).toHaveCount(0);
  expect(sent.filter(s => s.method === 'PATCH').map(s => s.body)).toEqual([
    { profileName: 'handle' },
    { publicProfile: false }
  ]);
});

test('Settings: a refused choice of name goes with the choice once the profile is private', async ({ page }) => {
  await mockSettings(page, { ...ME, publicProfile: true });
  await page.route('**/api/me', route =>
    route.request().postData()?.includes('profileName')
      ? route.fulfill({ status: 503, json: { error: 'Try again later' } })
      : route.fallback()
  );
  await page.goto('/settings?section=history');
  await page.getByRole('radiogroup', { name: 'Name shown' }).getByRole('radio', { name: 'Username' }).click();
  await expect(page.getByRole('alert')).toHaveText('Try again later');
  await page.getByRole('radiogroup', { name: 'Public profile' }).getByRole('radio', { name: 'Disabled' }).click();
  await expect(page.getByRole('radiogroup', { name: 'Name shown' })).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('Settings shows an admin the way to the admin page, and the account button offers History', async ({ page }) => {
  await mockSettings(page, { ...ME, role: 'admin' });
  await page.route('**/api/history', route => route.fulfill({ json: { entries: [] } }));
  await page.goto('/settings?section=organizer');
  await expect(page.getByRole('link', { name: 'Admin' })).toHaveAttribute('href', '/admin');
  await page.getByRole('navigation', { name: 'Settings' }).getByRole('link', { name: 'History' }).click();
  await page.getByRole('link', { name: 'View history' }).click();
  // Arriving takes the focus, which would close the menu.
  await expect(page.getByText('No events yet.')).toBeVisible();
  await page.locator('.site-head').getByRole('button', { name: 'Account' }).click();
  await expect(page.locator('.tm-acct-menu').getByRole('link', { name: 'History' })).toHaveAttribute(
    'href',
    '/history'
  );
});

// ---------- My data ----------

const NO_HOLDS = { running: [], ownedStores: [] };

/**
 * Settings' My data against a mocked account: the wipe answers a new
 * username, and organizer history must wait. `holds` is what the dialogs
 * read as they open; with none, the server still refuses organizer history.
 */
async function mockMyData(page: Page, holds: { running: unknown[]; ownedStores: string[] } = NO_HOLDS) {
  const sent: { method: string; url: string; body: unknown }[] = [];
  let user: typeof ME | null = ME;
  await page.route('**/api/**', route => {
    const request = route.request();
    const url = new URL(request.url());
    const body = request.postDataJSON() as Record<string, unknown> | null;
    sent.push({ method: request.method(), url: url.pathname + url.search, body });
    if (url.pathname === '/api/me/data' && url.searchParams.has('holds')) {
      return route.fulfill({ json: holds });
    }
    if (url.pathname === '/api/me/data' && request.method() === 'GET') {
      return route.fulfill({
        body: '# Your data on Ciphermaniac\n',
        headers: {
          'content-type': 'text/markdown',
          'content-disposition': 'attachment; filename="ciphermaniac-mary.md"'
        }
      });
    }
    if (url.pathname === '/api/me/data') {
      const parts = (body?.parts ?? []) as string[];
      if (parts.includes('organizer')) {
        return route.fulfill({
          status: 409,
          json: {
            error: 'End your running events first',
            running: [{ code: 'LIVE01', name: 'Friday Cup' }],
            ownedStores: []
          }
        });
      }
      user = {
        ...ME,
        handle: 'quiet-otter-41',
        popId: null,
        firstName: null,
        lastName: null,
        birthDate: null
      } as never;
      return route.fulfill({ json: { user } });
    }
    if (url.pathname === '/api/me' && request.method() === 'DELETE') {
      user = null;
      return route.fulfill({ status: 204 });
    }
    if (url.pathname === '/api/me') {
      return route.fulfill({ json: { user, providers: ['google'] } });
    }
    if (url.pathname === '/api/applications/mine') {
      return route.fulfill({ json: { application: null } });
    }
    return route.fulfill({ json: {} });
  });
  return sent;
}

test('Settings: My data exports the parts ticked as a Markdown download @mobile', async ({ page }) => {
  const sent = await mockMyData(page);
  await page.goto('/settings?section=data');
  await page.getByRole('button', { name: 'Export data' }).click();
  const dialog = page.getByRole('dialog', { name: 'Export data' });
  await expect(dialog.getByRole('checkbox')).toHaveCount(5);
  await expect(dialog.getByRole('button', { name: 'Download all' })).toBeEnabled();
  await dialog.getByRole('checkbox', { name: /^Account/ }).uncheck();
  const download = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Download', exact: true }).click();
  expect((await download).suggestedFilename()).toBe('ciphermaniac-mary.md');
  expect(sent.find(s => s.url.startsWith('/api/me/data'))?.url).toBe(
    '/api/me/data?parts=profile,username,events,organizer'
  );
  await expect(dialog).toBeHidden();
});

test('Settings: a tap outside Export data closes it, one outside Wipe data does not, and the page holds still under both @mobile', async ({
  page
}) => {
  await mockMyData(page);
  await page.goto('/settings?section=data');
  const overflow = () => page.evaluate(() => getComputedStyle(document.documentElement).overflow);
  for (const [name, closes] of [
    ['Export data', true],
    ['Wipe data', false]
  ] as const) {
    await page.getByRole('button', { name }).click();
    const dialog = page.getByRole('dialog', { name });
    await expect(dialog).toBeVisible();
    expect(await overflow()).toBe('hidden');
    await page.mouse.click(4, 4);
    if (!closes) {
      await expect(dialog).toBeVisible();
      await page.keyboard.press('Escape');
    }
    await expect(dialog).toBeHidden();
    expect(await overflow()).toBe('visible');
  }
});

test('Settings: a wipe is chosen, reviewed, then sent, and says what holds it up @mobile', async ({ page }) => {
  const sent = await mockMyData(page);
  await page.goto('/settings?section=data');
  await page.getByRole('button', { name: 'Wipe data' }).click();
  const dialog = page.getByRole('dialog', { name: 'Wipe data' });
  const review = dialog.getByRole('button', { name: 'Review' });
  await expect(review).toBeDisabled();
  await dialog.getByRole('checkbox', { name: /^Organizer history/ }).check();
  await review.click();
  await dialog.getByRole('button', { name: 'Wipe 1' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('End your running events first');
  await expect(dialog.getByRole('link', { name: 'Friday Cup' })).toHaveAttribute('href', '/t/LIVE01');
  await dialog.getByRole('button', { name: 'Back' }).click();
  await dialog.getByRole('checkbox', { name: /^Organizer history/ }).uncheck();
  await dialog.getByRole('checkbox', { name: /^Username/ }).check();
  await dialog.getByRole('checkbox', { name: /^Profile/ }).check();
  await review.click();
  await dialog.getByRole('button', { name: 'Wipe 2' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('Wiped: Profile, Username')).toBeVisible();
  expect(sent.filter(s => s.method === 'POST').at(-1)?.body).toEqual({ parts: ['profile', 'username'] });
  await page.getByRole('navigation', { name: 'Settings' }).getByRole('link', { name: 'Username' }).click();
  await expect(page.getByRole('textbox', { name: 'Username' })).toHaveValue('quiet-otter-41');
});

test('Settings: organizer history held up by a running event says so before anything is chosen', async ({ page }) => {
  const sent = await mockMyData(page, { running: [{ code: 'LIVE01', name: 'Friday Cup' }], ownedStores: [] });
  await page.goto('/settings?section=data');
  await page.getByRole('button', { name: 'Wipe data' }).click();
  const dialog = page.getByRole('dialog', { name: 'Wipe data' });
  await expect(dialog.getByText('End your running events first')).toBeVisible();
  await expect(dialog.getByRole('link', { name: 'Friday Cup' })).toHaveAttribute('href', '/t/LIVE01');
  await expect(dialog.getByRole('checkbox', { name: /^Organizer history/ })).toBeDisabled();
  await dialog.getByRole('checkbox', { name: /^Profile/ }).check();
  await dialog.getByRole('button', { name: 'Review' }).click();
  await dialog.getByRole('button', { name: 'Wipe 1' }).click();
  await expect(dialog).toBeHidden();
  expect(sent.filter(s => s.method === 'POST').at(-1)?.body).toEqual({ parts: ['profile'] });
});

test('Settings: a deletion held up by a store says so, and takes no typing until it is handed over', async ({
  page
}) => {
  const sent = await mockMyData(page, { running: [], ownedStores: ['Combat Power Gaming'] });
  await page.goto('/settings?section=data');
  await page.getByRole('button', { name: 'Delete account' }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete your account?' });
  await expect(dialog.getByText('Hand over the stores you own first')).toBeVisible();
  await expect(dialog.getByRole('listitem').filter({ hasText: 'Combat Power Gaming' })).toBeVisible();
  await expect(dialog.getByRole('textbox')).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'Delete account' })).toBeDisabled();
  expect(sent.some(s => s.method === 'DELETE')).toBe(false);
});

test('Settings: deleting asks for the username typed out, then signs out @mobile', async ({ page }) => {
  const sent = await mockMyData(page);
  await page.goto('/settings?section=data');
  await page.getByRole('button', { name: 'Delete account' }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete your account?' });
  const remove = dialog.getByRole('button', { name: 'Delete account' });
  await expect(remove).toBeDisabled();
  await dialog.getByRole('textbox').fill('mar');
  await expect(remove).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await page.getByRole('button', { name: 'Delete account' }).click();
  await expect(dialog.getByRole('textbox')).toHaveValue('');
  await dialog.getByRole('textbox').fill('mary');
  await remove.click();
  await expect(page).toHaveURL(/:\d+\/$/);
  expect(sent.find(s => s.method === 'DELETE')?.body).toEqual({ confirm: 'mary' });
});

// ---------- The event page: a signed-in player ----------

const run = commandRunner(freshContext(3, '10/10/2026 10:00:00'));

/** A Swiss event of four with round 1 paired, its players known by Player ID at a sanctioned one. */
function roundOne(sanctioned: boolean): Tournament {
  const names = [
    ['Ash', 'Ketchum', '1001'],
    ['Misty', 'Waterflower', '1002'],
    ['Brock', 'Harrison', '1003'],
    ['Gary', 'Oak', '1004']
  ];
  const adds = names.map(
    ([firstName, lastName, id]) =>
      ({ type: 'addPlayer', player: { firstName, lastName, ...(sanctioned ? { id } : {}) } }) as Command
  );
  return run(emptyTournament({ name: 'Friday League' }), ...adds, { type: 'pairRound', pod: 'masters' });
}

/** The event page's API for an event where players report: the view, who the viewer is, and the asks it gets. */
async function mockEvent(
  page: Page,
  t: Tournament,
  options: {
    sanctioned: boolean;
    user: typeof ME | null;
    linked?: boolean;
    refuse?: boolean;
    /** The account holds the player's seat already, so a device asking with it is given no token. */
    tokenless?: boolean;
    /** Staff dropped Ash after round 1. */
    dropped?: boolean;
  }
) {
  const code = 'LEAGUE';
  const keys = assignKeys(t, {});
  const ash = t.players.find(p => p.lastName === 'Ketchum')?.id ?? '';
  const shownT = publicTournament(t, keys, !options.sanctioned);
  const published: PublishedView = {
    code,
    mode: 'swiss',
    version: 2,
    updatedAt: 0,
    tournament: options.dropped
      ? { ...shownT, players: shownT.players.map(p => (p.id === keys[ash] ? { ...p, droppedAfter: 1 } : p)) }
      : shownT,
    pending: [],
    reports: [],
    divisions: publicDivisions(t, keys, Date.UTC(2026, 9, 3)),
    decks: {},
    settings: { ...DEFAULT_SETTINGS, sanctioned: options.sanctioned, playerReporting: true }
  };
  const asks: { method: string; path: string; body: unknown }[] = [];
  let linked = options.linked ?? (options.sanctioned && Boolean(options.user));
  let reporter = true;
  let held: Promise<void> | null = null;
  /** What Ash reported, as the server keeps it: a result files one, a withdrawal takes it back. */
  const fileReport = (body: { result?: PlayerResult; withdraw?: true }) => {
    const match = published.tournament.pods[0]?.rounds[0]?.matches.find(m => m.p1 === keys[ash] || m.p2 === keys[ash]);
    if (match && body.result) {
      const report = { pod: 'masters' as const, round: 1, table: match.table, p1: match.p1, p2: match.p2 ?? '' };
      published.reports = [
        {
          ...report,
          by: keys[ash] ?? '',
          outcome: reportedOutcome(match, keys[ash] ?? '', body.result),
          at: Date.now()
        }
      ];
    } else if (body.withdraw) {
      published.reports = [];
    }
  };
  await page.route(`**/tournaments/v1/${code}.json`, route =>
    route.fulfill({ json: published, headers: { 'access-control-allow-origin': '*' } })
  );
  await page.route('**/api/**', async route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    asks.push({ method: request.method(), path: pathname, body: request.postDataJSON() as unknown });
    if (pathname === '/api/me') {
      return route.fulfill({ json: { user: options.user, providers: ['google', 'discord'] } });
    }
    if (pathname === `/api/tournaments/${code}/report`) {
      if ((request.postDataJSON() as { lookup?: boolean }).lookup) {
        const shown = published.tournament.players.find(player => player.id === keys[ash])!;
        const candidates = [{ key: shown.id, firstName: shown.firstName, lastName: shown.lastName }];
        return route.fulfill({ json: { candidates, view: published } });
      }
      if ((options.refuse || !reporter) && (request.postDataJSON() as { result?: string }).result) {
        return route.fulfill({ status: 403, json: { error: 'Someone else is already reporting for this player.' } });
      }
      linked = Boolean(options.user);
      fileReport(request.postDataJSON() as { result?: PlayerResult; withdraw?: true });
      return route.fulfill({
        json: {
          key: keys[ash],
          view: published,
          reporter,
          linked: linked && reporter,
          ...(options.tokenless || !reporter ? {} : { reportToken: 'seat' })
        }
      });
    }
    if (pathname === `/api/tournaments/${code}/claim`) {
      linked = false;
      return route.fulfill({ status: 204 });
    }
    if (pathname === `/api/tournaments/${code}`) {
      const via = options.sanctioned ? 'pop' : 'claim';
      const claim = options.sanctioned ? { popId: '1001' } : { lastName: 'Ketchum', firstName: 'Ash' };
      const viewer = linked
        ? { role: null, me: keys[ash], via, claim, signedIn: true }
        : { role: null, me: null, via: null, signedIn: true };
      // A held read answers as the account stood when it was asked.
      const wait = held;
      held = null;
      await wait;
      return route.fulfill({ json: { ...published, viewer } });
    }
    return route.fulfill({ status: 404, json: { error: 'Not found' } });
  });
  return {
    code,
    asks,
    /** An answer of Ash's lands without their page hearing of it but by the event's next update. */
    land: (result: PlayerResult) => {
      fileReport({ result });
      published.version++;
    },
    /** Staff enter a tie for Ash's match. */
    settle: () => {
      const match = published.tournament.pods[0]?.rounds[0]?.matches.find(
        m => m.p1 === keys[ash] || m.p2 === keys[ash]
      );
      match!.outcome = 'tie';
      published.version++;
    },
    /** Staff release the player, or the account's Claim is made on another device. */
    setLinked: (value: boolean) => {
      linked = value;
    },
    /** Staff reset reporting for the player, and another device took the seat. */
    takeSeat: () => {
      reporter = false;
    },
    /** Holds the next read of the view until the returned function lets it go. */
    holdNextRead: () => {
      let release = () => undefined as void;
      held = new Promise(resolve => {
        release = resolve;
      });
      return release;
    }
  };
}

/** The tab hidden and shown again, as when the player comes back to it from another app. */
const showAgain = (page: Page) =>
  page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });

/** The full reads of the event page's API copy: who the viewer is. */
const viewReads = (asks: { method: string; path: string }[], code: string) =>
  asks.filter(a => a.method === 'GET' && a.path === `/api/tournaments/${code}`).length;

test('signed in at an unsanctioned event, confirming the reporting player links it, and Not you? undoes it @mobile', async ({
  page
}) => {
  const { code, asks } = await mockEvent(page, roundOne(false), { sanctioned: false, user: { ...ME, popId: null } });
  await page.goto(`/t/${code}`);
  await expect(page.getByRole('heading', { name: 'Which player are you?' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign in' })).toHaveCount(0);
  await page.getByLabel('Last name').fill('Ketchum');
  await page.getByRole('button', { name: 'Find my match' }).click();
  await page.getByRole('button', { name: 'Show table' }).click();
  const who = page.locator('.tm-you-who');
  await expect(who).toContainText('Ash K.');
  // Finding a table links nothing: only confirming the reporting player does.
  await expect(who).not.toContainText('Linked to your account');
  await page.getByRole('button', { name: 'Report result' }).click();
  await page.getByLabel('Last name').fill('Ketchum');
  await page.getByRole('button', { name: 'Confirm reporting player' }).click();
  await expect(who).toContainText('Linked to your account');
  await who.getByRole('button', { name: 'Not you?' }).click();
  await page.getByRole('button', { name: 'Unlink' }).click();
  await expect(page.getByRole('heading', { name: 'Which player are you?' })).toBeVisible();
  expect(asks.filter(a => a.method === 'DELETE').map(a => a.path)).toEqual([`/api/tournaments/${code}/claim`]);
});

test('signed in at a sanctioned event as the player by POP ID, there is no question to answer', async ({ page }) => {
  const { code, asks } = await mockEvent(page, roundOne(true), {
    sanctioned: true,
    user: { ...ME, popId: '1001' }
  });
  await page.goto(`/t/${code}`);
  await expect(page.locator('.tm-you-who')).toContainText('Ash Ketchum');
  await expect(page.getByRole('heading', { name: 'Which player are you?' })).toHaveCount(0);
  await expect(page.locator('.tm-you-who').getByRole('button', { name: 'Not you?' })).toHaveCount(0);
  // The account takes the reporting seat for its player, once, by its POP ID.
  await expect
    .poll(() => asks.filter(a => a.path.endsWith('/report')).map(a => (a.body as { popId?: string }).popId))
    .toEqual(['1001']);
  await expect(page.getByRole('button', { name: 'Report result' })).toBeVisible();
});

test('an event’s player is led back to the dashboard’s Playing tab, a stranger to the dashboard’s own pick', async ({
  page
}) => {
  const { code } = await mockEvent(page, roundOne(true), { sanctioned: true, user: { ...ME, popId: '1001' } });
  await page.goto(`/t/${code}`);
  const back = page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'Your events' });
  await expect(page.locator('.tm-you-who')).toContainText('Ash Ketchum');
  await expect(back).toHaveAttribute('href', '/?tab=playing');
  await page.unrouteAll();
  await mockEvent(page, roundOne(true), { sanctioned: true, user: { ...ME, popId: '9999' }, linked: false });
  await page.goto(`/t/${code}`);
  await expect(back).toHaveAttribute('href', '/');
});

test('a Claim released or made elsewhere reaches the open page when it is shown again, at most every half minute', async ({
  page
}) => {
  await page.clock.install();
  const { code, asks, setLinked } = await mockEvent(page, roundOne(false), {
    sanctioned: false,
    user: { ...ME, popId: null },
    linked: true
  });
  await page.goto(`/t/${code}`);
  await expect(page.locator('.tm-you-who')).toContainText('Linked to your account');
  setLinked(false);
  await showAgain(page);
  await expect(page.getByRole('heading', { name: 'Which player are you?' })).toBeVisible();
  const reads = viewReads(asks, code);
  setLinked(true);
  await showAgain(page);
  await page.clock.runFor(1000);
  expect(viewReads(asks, code), 'shown again within the half minute, nothing more is asked').toBe(reads);
  await page.clock.runFor(30_000);
  await showAgain(page);
  await expect(page.locator('.tm-you-who')).toContainText('Linked to your account');
});

test('a report refused as not the player’s asks again who the viewer is', async ({ page }) => {
  const { code, asks } = await mockEvent(page, roundOne(true), {
    sanctioned: true,
    user: { ...ME, popId: '1001' },
    refuse: true
  });
  await page.goto(`/t/${code}`);
  await page.getByRole('button', { name: 'Report result' }).click();
  const reads = viewReads(asks, code);
  await page.getByRole('button', { name: 'I won' }).click();
  await expect(page.getByRole('alert')).toContainText('Someone else is already reporting');
  await expect.poll(() => viewReads(asks, code)).toBe(reads + 1);
});

test('a report refused once another device took the seat asks for it again, and stops offering to report', async ({
  page
}) => {
  const { code, asks, takeSeat } = await mockEvent(page, roundOne(true), {
    sanctioned: true,
    user: { ...ME, popId: '1001' },
    tokenless: true
  });
  await page.goto(`/t/${code}`);
  await page.getByRole('button', { name: 'Report result' }).click();
  takeSeat();
  await showAgain(page);
  await page.getByRole('button', { name: 'I won' }).click();
  await expect(page.locator('p.tm-you-panel')).toContainText('Someone else is already reporting');
  await expect(page.getByRole('button', { name: 'I won' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Report result' })).toHaveCount(0);
  const seatAsks = asks.filter(a => a.path.endsWith('/report') && !(a.body as { result?: string }).result);
  expect(seatAsks.map(a => (a.body as { popId?: string }).popId)).toEqual(['1001', '1001']);
});

test('an account whose POP ID is no longer the player’s stops being shown as them on this device', async ({ page }) => {
  const { code, setLinked } = await mockEvent(page, roundOne(true), {
    sanctioned: true,
    user: { ...ME, popId: '1001' }
  });
  await page.goto(`/t/${code}`);
  await expect(page.getByRole('button', { name: 'Report result' })).toBeVisible();
  setLinked(false);
  await showAgain(page);
  await expect(page.getByRole('heading', { name: 'Which player are you?' })).toBeVisible();
  await expect(page.locator('.tm-you-who')).toHaveCount(0);
});

test('a read of who the viewer is that lands after they unlink does not link them again', async ({ page }) => {
  const { code, holdNextRead } = await mockEvent(page, roundOne(false), {
    sanctioned: false,
    user: { ...ME, popId: null },
    linked: true
  });
  await page.goto(`/t/${code}`);
  const who = page.locator('.tm-you-who');
  await expect(who).toContainText('Linked to your account');
  const release = holdNextRead();
  const read = page.waitForRequest(
    r => r.method() === 'GET' && new URL(r.url()).pathname === `/api/tournaments/${code}`
  );
  await showAgain(page);
  await read;
  await who.getByRole('button', { name: 'Not you?' }).click();
  await page.getByRole('button', { name: 'Unlink' }).click();
  await expect(page.getByRole('heading', { name: 'Which player are you?' })).toBeVisible();
  const answered = page.waitForResponse(r => new URL(r.url()).pathname === `/api/tournaments/${code}`);
  release();
  await (await answered).finished();
  await page.evaluate(
    () =>
      new Promise(resolve => {
        setTimeout(resolve, 100);
      })
  );
  await expect(page.getByRole('heading', { name: 'Which player are you?' })).toBeVisible();
  await expect(page.getByText('Linked to your account')).toHaveCount(0);
});

/** The result reports the page sent: what they said and the token with it. */
const reportsSent = (asks: { path: string; body: unknown }[]) =>
  asks
    .filter(a => a.path.endsWith('/report') && (a.body as { result?: string }).result)
    .map(a => {
      const { popId, lastName, firstName, reportToken } = a.body as Record<string, unknown>;
      return { popId, lastName, firstName, reportToken: reportToken ?? null };
    });

test('on a device that never asked, an account linked by its Claim reports as its player without the question @mobile', async ({
  page
}) => {
  const { code, asks } = await mockEvent(page, roundOne(false), {
    sanctioned: false,
    user: { ...ME, popId: null },
    linked: true,
    tokenless: true
  });
  await page.goto(`/t/${code}`);
  await expect(page.locator('.tm-you-who')).toContainText('Linked to your account');
  await expect(page.getByRole('heading', { name: 'Which player are you?' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Report result' }).click();
  await page.getByRole('button', { name: 'I won' }).click();
  await expect
    .poll(() => reportsSent(asks))
    .toEqual([{ popId: undefined, lastName: 'Ketchum', firstName: 'Ash', reportToken: null }]);
});

test('on a 320px phone, every report answer stays inside the match box @mobileOnly', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const { code } = await mockEvent(page, roundOne(false), {
    sanctioned: false,
    user: { ...ME, popId: null },
    linked: true,
    tokenless: true
  });
  await page.goto(`/t/${code}`);
  await page.getByRole('button', { name: 'Report result' }).click();
  const box = await page.locator('.tm-you').boundingBox();
  for (const name of ['I won', 'I lost', 'Tie']) {
    const answer = await page.getByRole('button', { name, exact: true }).boundingBox();
    expect((answer?.x ?? 0) + (answer?.width ?? 0)).toBeLessThanOrEqual((box?.x ?? 0) + (box?.width ?? 0));
  }
});

test('a report filed stays on the strip after a reload, and pressing it again asks before taking it back @mobile', async ({
  page
}) => {
  const { code, asks } = await mockEvent(page, roundOne(true), {
    sanctioned: true,
    user: { ...ME, popId: '1001' },
    tokenless: true
  });
  await page.goto(`/t/${code}`);
  await page.getByRole('button', { name: 'Report result' }).click();
  await page.getByRole('button', { name: 'I won' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'You reported a win' })).toBeVisible();
  await page.reload();
  const strip = page.locator('.tm-you-top');
  await expect(strip).toContainText('Reported a win');
  await expect(page.getByRole('button', { name: 'Report result' })).toHaveCount(0);
  await strip.getByRole('button', { name: 'Change' }).click();
  const won = page.getByRole('button', { name: 'I won' });
  await expect(won).toHaveAttribute('aria-pressed', 'true');
  // A second press of the answer filed is a question, not a withdrawal.
  await won.click();
  const ask = page.getByRole('group', { name: 'Take back' });
  await expect(ask).toContainText('Take back your win?');
  await ask.getByRole('button', { name: 'Keep it' }).click();
  await expect(ask).toHaveCount(0);
  await expect(won).toHaveAttribute('aria-pressed', 'true');
  expect(asks.filter(a => (a.body as { withdraw?: boolean } | null)?.withdraw)).toEqual([]);
  await won.click();
  await ask.getByRole('button', { name: 'Take back' }).click();
  await expect(won).toHaveAttribute('aria-pressed', 'false');
  expect(asks.filter(a => (a.body as { withdraw?: boolean } | null)?.withdraw)).toHaveLength(1);
});

test('a report whose answer is lost stays pressed and is sent again by itself', async ({ page }) => {
  const { code, asks } = await mockEvent(page, roundOne(true), {
    sanctioned: true,
    user: { ...ME, popId: '1001' },
    tokenless: true
  });
  let lost = 0;
  const sent = new Set<unknown>();
  await page.route(`**/api/tournaments/${code}/report`, route => {
    const { result, tap } = route.request().postDataJSON() as { result?: string; tap?: number };
    if (result) {
      sent.add(tap);
    }
    return result && lost++ < 2 ? route.abort('connectionreset') : route.fallback();
  });
  await page.goto(`/t/${code}`);
  await page.getByRole('button', { name: 'Report result' }).click();
  const won = page.getByRole('button', { name: 'I won' });
  await won.click();
  await expect.poll(() => lost).toBe(2);
  await expect(won).toHaveAttribute('aria-pressed', 'true');
  await expect(won).toBeDisabled();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByRole('status').filter({ hasText: 'You reported a win' })).toBeVisible();
  expect(asks.filter(a => (a.body as { result?: string } | null)?.result)).toHaveLength(1);
  expect(sent.size, 'every copy names the one tap').toBe(1);
});

test('an earlier answer that lands neither stops the last tap nor clears why it was refused', async ({ page }) => {
  await page.clock.install();
  const { code, land } = await mockEvent(page, roundOne(true), {
    sanctioned: true,
    user: { ...ME, popId: '1001' },
    tokenless: true
  });
  let server: 'silent' | 'refusing' | 'up' = 'silent';
  const refusal = { status: 409, json: { error: 'That match has changed. Look again.' } };
  await page.route(`**/api/tournaments/${code}/report`, route =>
    server === 'up' || !(route.request().postDataJSON() as { result?: string }).result
      ? route.fallback()
      : server === 'silent'
        ? route.abort('connectionreset')
        : route.fulfill(refusal)
  );
  await page.goto(`/t/${code}`);
  await page.getByRole('button', { name: 'Report result' }).click();
  const won = page.getByRole('button', { name: 'I won' });
  const status = page.locator('.tm-you-status');
  await won.click();
  land('loss');
  await page.clock.runFor(11_000);
  await expect(status).toHaveText('You reported a loss');
  await expect(won, 'still on its way').toHaveAttribute('aria-pressed', 'true');
  server = 'refusing';
  await page.clock.runFor(5000);
  const refused = page.getByRole('alert').filter({ hasText: 'That match has changed' });
  await expect(refused).toBeVisible();
  land('tie');
  await page.clock.runFor(11_000);
  await expect(status).toHaveText('You reported a tie');
  await expect(refused).toBeVisible();
  server = 'up';
  await won.click();
  await expect(status).toHaveText('You reported a win');
  await expect(refused).toHaveCount(0);
});

test('a report that never got through leaves no error once staff enter the result', async ({ page }) => {
  await page.clock.install();
  const { code, settle } = await mockEvent(page, roundOne(true), {
    sanctioned: true,
    user: { ...ME, popId: '1001' },
    tokenless: true
  });
  await page.route(`**/api/tournaments/${code}/report`, route =>
    (route.request().postDataJSON() as { result?: string }).result ? route.abort('connectionreset') : route.fallback()
  );
  await page.goto(`/t/${code}`);
  await page.getByRole('button', { name: 'Report result' }).click();
  await page.getByRole('button', { name: 'I won' }).click();
  await page.clock.runFor(61_000);
  const strip = page.locator('.tm-you');
  await expect(strip.getByRole('alert')).toBeVisible();
  settle();
  await page.clock.runFor(31_000);
  await expect(strip).toContainText('You tied');
  await expect(strip.getByRole('alert')).toHaveCount(0);
});

test('a player staff dropped sees Dropped and the round on their strip, and nothing left to ask staff', async ({
  page
}) => {
  const { code } = await mockEvent(page, roundOne(true), {
    sanctioned: true,
    user: { ...ME, popId: '1001' },
    tokenless: true,
    dropped: true
  });
  await page.goto(`/t/${code}`);
  const strip = page.locator('.tm-you-top');
  await expect(strip).toHaveText('DroppedAfter round 1');
  await expect(page.locator('.tm-you-who')).toContainText('Ash Ketchum');
  await expect(page.getByRole('button', { name: 'Report result' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Request drop' })).toHaveCount(0);
});

test('on a device that never asked, an account that holds its player’s seat by POP ID reports without a token', async ({
  page
}) => {
  const { code, asks } = await mockEvent(page, roundOne(true), {
    sanctioned: true,
    user: { ...ME, popId: '1001' },
    tokenless: true
  });
  await page.goto(`/t/${code}`);
  await expect(page.locator('.tm-you-who')).toContainText('Ash Ketchum');
  await page.getByRole('button', { name: 'Report result' }).click();
  await page.getByRole('button', { name: 'I won' }).click();
  await expect
    .poll(() => reportsSent(asks))
    .toEqual([{ popId: '1001', lastName: undefined, firstName: undefined, reportToken: null }]);
  await expect(page.getByText('Someone else is already reporting')).toHaveCount(0);
});

test('signed out, the question offers sign-in that comes back to the event', async ({ page }) => {
  const { code } = await mockEvent(page, roundOne(false), { sanctioned: false, user: null });
  await page.goto(`/t/${code}`);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('link', { name: 'Sign in with Google' })).toHaveAttribute(
    'href',
    `/api/auth/login/google?next=%2Ft%2F${code}`
  );
});

test('a list this device held before is not offered to the signed-in account of the same name, and its token stays', async ({
  page
}) => {
  const code = 'DECKS1';
  const t = run(emptyTournament({ name: 'Cup' }));
  const keys = assignKeys(t, {});
  const published: PublishedView = {
    code,
    mode: 'swiss',
    version: 1,
    updatedAt: 0,
    tournament: publicTournament(t, keys),
    pending: [],
    reports: [],
    divisions: {},
    decks: {},
    settings: { ...DEFAULT_SETTINGS, decklists: 'open' }
  };
  const profile = { popId: '1001', firstName: 'Mary', lastName: 'Jackson', birthDate: '02/27/1995' };
  const mine = {
    ...profile,
    deck: '60 Grass Energy',
    mode: 'digital',
    archetype: null,
    submittedAt: 0,
    problems: [],
    registered: true,
    fromList: true,
    locked: true
  };
  const reads: URLSearchParams[] = [];
  await page.addInitScript(
    ([key, value]) => {
      if (localStorage.getItem(key) === null) {
        localStorage.setItem(key, value);
      }
    },
    [`cm-decklist:${code}`, JSON.stringify({ profile, token: 'kept' })]
  );
  await page.route(`**/tournaments/v1/${code}.json`, route =>
    route.fulfill({ json: published, headers: { 'access-control-allow-origin': '*' } })
  );
  await page.route('**/api/**', route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === '/api/me') {
      return route.fulfill({ json: { user: { ...ME, popId: null }, providers: [] } });
    }
    if (pathname === `/api/tournaments/${code}/decklists`) {
      reads.push(new URL(request.url()).searchParams);
      return route.fulfill({ json: { mine } });
    }
    return route.fulfill({ json: { ...published, viewer: { role: null, me: null, via: null, signedIn: true } } });
  });
  await page.goto(`/t/${code}?tab=decklist`);
  await expect
    .poll(() => page.evaluate(key => localStorage.getItem(key), `cm-decklist:${code}`))
    .toBe(JSON.stringify({ token: 'kept' }));
  expect(await page.evaluate(key => sessionStorage.getItem(key), `cm-decklist:${code}`)).toBe(JSON.stringify(profile));
  // Holding the list proves it was sent from here, not that it is the account holder's.
  await expect(page.locator('.tm-reg-who')).toContainText('Mary Jackson');
  await expect(page.getByRole('button', { name: 'Save ID to my profile' })).toHaveCount(0);
  await page.evaluate(() => sessionStorage.clear());
  await page.reload();
  await expect(page.locator('.tm-reg-who')).toContainText('Mary Jackson');
  expect(reads.at(-1)?.get('token')).toBe('kept');
  expect(reads.at(-1)?.get('popId')).toBeFalsy();
  expect(await page.evaluate(key => localStorage.getItem(key), `cm-decklist:${code}`)).toBe(
    JSON.stringify({ token: 'kept' })
  );
});

/**
 * An event taking decklists, whose functions hold a list for each of its two
 * players, each read by whose it is and no token; the signed-in account owns
 * the first, until `claim` makes its Claim the second's (unsanctioned).
 */
async function mockOwnList(page: Page, sanctioned: boolean) {
  const code = 'DECKS2';
  const players = [
    { firstName: 'Mary', lastName: 'Jackson', popId: '1001', deck: '60 Grass Energy' },
    { firstName: 'Ash', lastName: 'Ketchum', popId: '1002', deck: '60 Fire Energy' }
  ];
  const t = run(
    emptyTournament({ name: 'Cup' }),
    ...players.map(
      ({ firstName, lastName, popId }) =>
        ({ type: 'addPlayer', player: { firstName, lastName, ...(sanctioned ? { id: popId } : {}) } }) as Command
    )
  );
  const keys = assignKeys(t, {});
  const published: PublishedView = {
    code,
    mode: 'swiss',
    version: 1,
    updatedAt: 0,
    tournament: publicTournament(t, keys, !sanctioned),
    pending: [],
    reports: [],
    divisions: {},
    decks: {},
    settings: { ...DEFAULT_SETTINGS, decklists: 'open', sanctioned }
  };
  const listOf = (player: (typeof players)[number]) => ({
    popId: sanctioned ? player.popId : '',
    firstName: player.firstName,
    lastName: player.lastName,
    birthDate: sanctioned ? '02/27/1995' : '',
    deck: player.deck,
    mode: 'digital',
    archetype: null,
    submittedAt: 0,
    problems: [],
    registered: true,
    fromList: true,
    locked: true
  });
  let owned = 0;
  const viewerOf = (index: number) => {
    const { firstName, lastName, popId } = players[index]!;
    const me = keys[t.players[index]!.id];
    return sanctioned
      ? { role: null, me, via: 'pop', claim: { popId }, signedIn: true }
      : { role: null, me, via: 'claim', claim: { firstName, lastName }, signedIn: true };
  };
  const lists: { method: string; query: Record<string, string> }[] = [];
  await page.route(`**/tournaments/v1/${code}.json`, route =>
    route.fulfill({ json: published, headers: { 'access-control-allow-origin': '*' } })
  );
  await page.route('**/api/**', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/me') {
      return route.fulfill({ json: { user: { ...ME, popId: sanctioned ? '1001' : null }, providers: [] } });
    }
    if (url.pathname === `/api/tournaments/${code}/decklists`) {
      const query = Object.fromEntries(url.searchParams);
      lists.push({ method: request.method(), query });
      const asked = players.findIndex(player =>
        sanctioned
          ? query.popId === player.popId
          : query.lastName === player.lastName && query.firstName === player.firstName
      );
      const own = asked === owned && !query.token;
      if (request.method() === 'DELETE') {
        return route.fulfill({ status: own ? 204 : 409, json: own ? undefined : { error: 'Locked' } });
      }
      return route.fulfill({ json: { decklists: [], known: true, mine: own ? listOf(players[asked]!) : null } });
    }
    return route.fulfill({ json: { ...published, viewer: viewerOf(owned) } });
  });
  return {
    code,
    lists,
    /** The account's Claim made the second player's, on another device. */
    claim: () => {
      owned = 1;
    }
  };
}

/** Withdraws from the event through the registration's menu, as its player does. */
async function withdrawFromMenu(page: Page) {
  await page.getByRole('button', { name: 'More' }).click();
  await page.getByRole('button', { name: 'Withdraw' }).click();
  await page.getByRole('group', { name: 'Withdraw' }).getByRole('button', { name: 'Withdraw' }).click();
  await expect(page.getByRole('status')).toHaveText('You’ve withdrawn.');
}

for (const sanctioned of [true, false]) {
  test(`on a device that kept no list, the account sees and withdraws its own, ${sanctioned ? 'by its POP ID' : 'by its Claim'}`, async ({
    page
  }) => {
    const { code, lists } = await mockOwnList(page, sanctioned);
    await page.goto(`/t/${code}?tab=decklist`);
    await expect(page.locator('.tm-reg-who')).toContainText('Mary Jackson');
    await expect(page.getByRole('textbox', { name: 'Decklist' })).toHaveValue('60 Grass Energy');
    await withdrawFromMenu(page);
    const owner = sanctioned ? { popId: '1001', birthYear: '1995' } : { firstName: 'Mary', lastName: 'Jackson' };
    expect(lists.map(ask => ask.method)).toEqual(['GET', 'DELETE']);
    expect(lists[1]?.query).toMatchObject(owner);
    for (const ask of lists) {
      expect(ask.query.token).toBeUndefined();
    }
  });
}

test('a list whose owner changes while the form is being edited shows the new owner’s, and withdraws theirs', async ({
  page
}) => {
  const { code, lists, claim } = await mockOwnList(page, false);
  await page.goto(`/t/${code}?tab=decklist`);
  const deck = page.getByRole('textbox', { name: 'Decklist' });
  await expect(deck).toHaveValue('60 Grass Energy');
  await deck.fill('59 Grass Energy');
  claim();
  await showAgain(page);
  await expect(deck).toHaveValue('60 Fire Energy');
  await expect(page.locator('.tm-reg-who')).toContainText('Ash Ketchum');
  await withdrawFromMenu(page);
  expect(lists.filter(ask => ask.method === 'DELETE').map(ask => ask.query)).toEqual([
    { popId: '', firstName: 'Ash', lastName: 'Ketchum' }
  ]);
});

/**
 * An event whose device kept the list it sent, with decklist settings
 * `settings`; its list reads back through `answer`, given which read this is and the list.
 */
async function mockKeptList(
  page: Page,
  settings: Partial<PublishedView['settings']>,
  answer: (read: number, list: unknown) => { status: number; json: unknown },
  started = false
) {
  const code = 'DECKS3';
  const t = { ...run(emptyTournament({ name: 'Cup' })), ...(started ? { startedAt: 1 } : {}) };
  const published: PublishedView = {
    code,
    mode: 'swiss',
    version: 1,
    updatedAt: 0,
    tournament: publicTournament(t, assignKeys(t, {})),
    pending: [],
    reports: [],
    divisions: {},
    decks: {},
    settings: { ...DEFAULT_SETTINGS, ...settings }
  };
  const profile = { popId: '1001', firstName: 'Mary', lastName: 'Jackson', birthDate: '02/27/1995' };
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [
    `cm-decklist:${code}`,
    JSON.stringify({ token: 'kept' })
  ] as const);
  await page.route(`**/tournaments/v1/${code}.json`, route =>
    route.fulfill({ json: published, headers: { 'access-control-allow-origin': '*' } })
  );
  let reads = 0;
  await page.route('**/api/**', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/me') {
      return route.fulfill({ json: { user: null, providers: [] } });
    }
    if (pathname === `/api/tournaments/${code}/decklists`) {
      reads += 1;
      return route.fulfill(answer(reads, list));
    }
    return route.fulfill({ json: { ...published, viewer: { role: null, me: null, via: null, signedIn: false } } });
  });
  const list = {
    ...profile,
    deck: '4 Iono PAL 185\n56 Basic {G} Energy SVE 1',
    mode: 'digital',
    archetype: null,
    submittedAt: 0,
    problems: [],
    registered: true,
    fromList: false,
    locked: true
  };
  return { code };
}

test('once round 1 is paired, the device that sent a list reads it back, read-only', async ({ page }) => {
  const { code } = await mockKeptList(
    page,
    { decklists: 'closed' },
    (_, list) => ({ status: 200, json: { known: true, mine: list } }),
    true
  );
  await page.goto(`/t/${code}`);
  await page.getByRole('tab', { name: 'Registration' }).click();
  await expect(page.locator('.tm-reg-who')).toContainText('Mary Jackson');
  await expect(page.locator('.tm-decklist-sent')).toHaveText('4 Iono PAL 185\n56 Basic {G} Energy SVE 1');
  await expect(page.getByRole('textbox', { name: 'Decklist' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'More' })).toHaveCount(0);
  await expect(page.getByText('Registration closed when round 1 was paired.')).toBeVisible();
});

test('a list that cannot be read says so, and opens nothing over it until a retry reads it', async ({ page }) => {
  const { code } = await mockKeptList(page, { decklists: 'open' }, (read, list) =>
    read === 1 ? { status: 500, json: { error: 'Down' } } : { status: 200, json: { known: true, mine: list } }
  );
  await page.goto(`/t/${code}?tab=decklist`);
  const status = page.locator('.tm-decklist-status');
  await expect(status).toContainText('Your decklist could not be loaded');
  await expect(page.getByRole('textbox', { name: 'Player ID' })).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Decklist' })).toHaveCount(0);
  await status.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('textbox', { name: 'Decklist' })).toHaveValue(
    '4 Iono PAL 185\n56 Basic {G} Energy SVE 1'
  );
  await expect(page.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  await expect(page.getByText('No changes to send')).toBeVisible();
});

// ---------- The dashboard (/host signed in) ----------

const SUMMARY = {
  code: 'OWNED1',
  name: 'Thursday Locals',
  startDate: '09/24/2026',
  mode: 'swiss',
  players: 12,
  rounds: 4,
  finished: true,
  role: 'owner',
  updatedAt: 0
};

/** The account's History, as mockAccount gives it, and the events it runs. */
async function mockDashboard(page: Page, user: typeof ME, events: (typeof SUMMARY)[] = []) {
  const errors = await mockAccount(page, user);
  await publishCopies(page);
  await page.route('**/api/tournaments', route => route.fulfill({ json: { tournaments: events } }));
  await page.route('**/api/applications/mine', route =>
    route.fulfill({ json: { application: null, eligible: { profile: true, email: true } } })
  );
  return errors;
}

test('the dashboard of a player who runs nothing is its Playing tab alone, the live match first @mobile', async ({
  page
}) => {
  const errors = await mockDashboard(page, ME);
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Playing');
  await expect(page.getByRole('tablist')).toHaveCount(0);
  await expect(page.locator('.tm-account-strip')).toHaveCount(0);
  const live = page.locator('.tm-dash-live');
  await expect(live).toContainText('Fixture Challenge & Friends · Round 2');
  await expect(live).toContainText('vs ');
  await expect(live.getByRole('link', { name: 'Your match' })).toHaveAttribute('href', '/t/LIVE01');
  // The live card has room for the deck's name beside its sprites, so a deck with none still reads; read aloud once.
  const deck = live.locator('.tm-dash-live-deck');
  await expect(deck.locator('> [aria-hidden="true"]')).toHaveText('Gardevoir ex');
  await expect(deck).toMatchAriaSnapshot('- paragraph: Gardevoir ex');
  const cup = page.locator('.tm-hist tbody tr.is-link', { hasText: 'Fixture Cup' });
  await expect(cup.locator('.tm-hist-place')).toHaveText('1st');
  // Decks are sprites alone here; their names stay in the tooltip and for assistive tech.
  await expect(page.locator('.tm-hist-icons .tm-hist-deck-name').first()).toBeHidden();
  await expect(page).toHaveTitle('Playing — Ciphermaniac Events');
  expect(errors).toEqual([]);
});

/** LIVE01 as an event where players report their own results. */
async function playersReport(page: Page) {
  const view = { ...LIVE.view, settings: { ...LIVE.view.settings, playerReporting: true } };
  await page.route('**/tournaments/v1/LIVE01.json', route =>
    route.fulfill({ json: view, headers: { 'access-control-allow-origin': '*' } })
  );
}

test('a player at an event where players report is led back to their match from any page but the Playing tab @mobile', async ({
  page
}) => {
  await mockDashboard(page, ME);
  await playersReport(page);
  await page.goto('/settings');
  const row = page.locator('.current-event a');
  await expect(row).toHaveAttribute('href', '/t/LIVE01');
  await expect(row).toContainText(/vs .+Fixture Challenge & Friends · Round 2/);
  await page.goto('/');
  await expect(page.locator('.tm-dash-live')).toBeVisible();
  await expect(row).toHaveCount(0);
});

test('whoever runs or staffs an event under way is led back to its console', async ({ page }) => {
  await mockDashboard(page, ME);
  await page.route('**/api/history', route =>
    route.fulfill({
      json: {
        entries: [],
        activity: [
          {
            code: 'LIVE01',
            name: 'Fixture Challenge & Friends',
            startDate: '10/03/2026',
            startsAt: '',
            format: 'Standard',
            status: 'live',
            role: 'staffed',
            store: null
          }
        ]
      }
    })
  );
  await page.goto('/history');
  await expect(page.locator('.current-event a')).toHaveAttribute('href', '/host/LIVE01');
  await expect(page.locator('.current-event a')).toContainText(/(playing|in)Fixture Challenge & Friends/);
});

test('a signed-out device that said who it is at an event is led back to its match from the home page', async ({
  page
}) => {
  await mockAccount(page, null);
  await publishCopies(page);
  await playersReport(page);
  await page.addInitScript(key => localStorage.setItem('cm-tournament-me:LIVE01', key), ENTRIES[0]?.key ?? '');
  await page.goto('/');
  await expect(page.locator('.current-event a')).toHaveAttribute('href', '/t/LIVE01');
});

test('the Playing tab always takes an event code, even when History fails to load @mobile', async ({ page }) => {
  await mockDashboard(page, ME);
  await page.route('**/api/history', route => route.fulfill({ status: 500, json: { error: 'Down' } }));
  await page.route('**/api/tournaments/K7RW2P*', route =>
    route.fulfill({ status: 404, json: { error: 'No such event' } })
  );
  await page.goto('/');
  const panel = page.getByRole('tabpanel', { name: 'Playing' });
  await expect(panel.getByRole('heading', { level: 2, name: 'Join an event' })).toBeVisible();
  await panel.getByRole('textbox', { name: 'Event code' }).fill(' k7rw2p ');
  await panel.getByRole('button', { name: 'Go' }).click();
  await expect(page).toHaveURL(/\/t\/K7RW2P$/);
});

test('with nothing being played, the next event the player is in leads the Playing tab with its check-in @mobile', async ({
  page
}) => {
  await mockDashboard(page, ME);
  const next = (code: string, name: string, startsAt: string, checkInAt: string): HistoryEntry => ({
    code,
    key: '7',
    name,
    startDate: '',
    startsAt,
    checkInAt,
    format: 'Standard',
    mode: 'swiss',
    status: 'upcoming',
    version: 1
  });
  const later = next('LATER1', 'Mill Street Challenge', '2099-11-28T10:00', '');
  const soon = next('SOON01', 'Riverside Thursday Cup', '2099-11-19T18:30', '2099-11-19T17:30');
  await page.route('**/api/history', route => route.fulfill({ json: { entries: [later, soon, ENTRIES[2]] } }));
  await page.goto('/');
  const lead = page.locator('.tm-dash-live');
  await expect(lead).toHaveCount(1);
  await expect(lead.locator('.tm-dash-live-event')).toHaveText(/^Riverside Thursday Cup · Thu, Nov 19/);
  await expect(lead.locator('.tm-dash-live-big')).toHaveText('Check-in 5:30 PM');
  await expect(lead.getByRole('link', { name: 'Your registration' })).toHaveAttribute('href', '/t/SOON01');
  // The rest still come up under it, without the one leading.
  const coming = page.locator('.tm-dash-section', { has: page.getByRole('heading', { name: 'Coming up' }) });
  await expect(coming).toContainText('Mill Street Challenge');
  await expect(coming).not.toContainText('Riverside Thursday Cup');
});

test('a player with no events yet is welcomed with the way to play, then the way to run events @mobile', async ({
  page
}) => {
  const errors = await mockDashboard(page, ME);
  await page.route('**/api/history', route => route.fulfill({ json: { entries: [] } }));
  await page.goto('/');
  const welcome = page.locator('.tm-welcome');
  await expect(welcome.getByRole('heading', { level: 2 })).toHaveText('Welcome to Ciphermaniac');
  await expect(welcome.locator('.tm-welcome-steps li strong')).toHaveText([
    'Find an event',
    'Add your Player ID',
    'Play'
  ]);
  await expect(welcome.getByRole('link', { name: 'Find events' })).toHaveAttribute(
    'href',
    'https://ciphermaniac.com/tools/event-locator'
  );
  await expect(welcome.getByRole('link', { name: 'Settings' })).toHaveAttribute('href', '/settings');
  await expect(welcome.getByRole('link', { name: 'Apply here' })).toHaveAttribute('href', '/apply');
  expect(errors).toEqual([]);
});

test('the dashboard’s account menu holds the account’s pages, and the way to apply only for a player', async ({
  page
}) => {
  await mockDashboard(page, ME);
  await page.goto('/');
  const button = page.getByRole('button', { name: 'Account' });
  await button.click();
  await expect(button).toHaveAttribute('aria-expanded', 'true');
  for (const [name, href] of [
    ['History', '/history'],
    ['Settings', '/settings'],
    ['Apply to run events', '/apply']
  ]) {
    await expect(page.locator('.tm-acct-menu').getByRole('link', { name })).toHaveAttribute('href', href);
  }
  await page.keyboard.press('Escape');
  await expect(page.locator('.tm-acct-menu')).toHaveCount(0);
  await page.unrouteAll();
  await mockDashboard(page, { ...ME, role: 'community' });
  await page.goto('/');
  await page.getByRole('button', { name: 'Account' }).click();
  await expect(page.locator('.tm-acct-menu').getByRole('link', { name: 'Apply to run events' })).toHaveCount(0);
});

test('the account menu takes focus as it opens, closes once focus leaves it, and Escape hands focus back', async ({
  page
}) => {
  await mockDashboard(page, ME);
  await page.goto('/');
  const button = page.getByRole('button', { name: 'Account' });
  // The picture's stand-in is the name's initial, as on every other avatar.
  await expect(button).toHaveText('M');
  const menu = page.locator('.tm-acct-menu');
  await button.focus();
  await page.keyboard.press('Enter');
  await expect(menu.getByRole('link', { name: 'History' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(button).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(menu.getByRole('link', { name: 'History' })).toBeFocused();
  // Back to the button keeps it open; past it, the menu closes rather than linger behind the focus.
  await page.keyboard.press('Shift+Tab');
  await expect(button).toBeFocused();
  await expect(menu).toBeVisible();
  await page.keyboard.press('Shift+Tab');
  await expect(menu).toHaveCount(0);
  await expect(button).toHaveAttribute('aria-expanded', 'false');
});

test('account selections close the menu and its last action signs out @mobile', async ({ page }) => {
  await mockDashboard(page, ME);
  let signedOut = false;
  await page.route('**/api/me', route =>
    route.fulfill({ json: { user: signedOut ? null : ME, providers: ['google', 'discord'] } })
  );
  await page.route('**/api/auth/logout', route => {
    expect(route.request().method()).toBe('POST');
    signedOut = true;
    return route.fulfill({ json: null });
  });
  await page.goto('/history');
  const account = page.getByRole('button', { name: 'Account', exact: true });
  const menu = page.locator('.tm-acct-menu');
  // Selecting the current page must close the menu too.
  await account.click();
  await menu.getByRole('link', { name: 'History', exact: true }).click();
  await expect(account).toHaveAttribute('aria-expanded', 'false');
  await account.click();
  await menu.getByRole('link', { name: 'Settings', exact: true }).click();
  await expect(page).toHaveURL(/\/settings$/);
  await expect(menu).toHaveCount(0);
  await account.click();
  await expect(menu.locator(':scope > :last-child')).toHaveText('Sign out');
  await menu.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(menu).toHaveCount(0);
  await expect(page).toHaveURL(/:\d+\/$/);
  await expect(account).toHaveCount(0);
  expect(signedOut).toBe(true);
});

test('on a short phone held sideways the account menu scrolls to its Sign out under the sticky head @mobileOnly', async ({
  page
}) => {
  await page.setViewportSize({ width: 667, height: 330 });
  await mockDashboard(page, { ...ME, role: 'admin', publicProfile: true });
  await page.goto('/history');
  await page.getByRole('button', { name: 'Account', exact: true }).click();
  const menu = page.locator('.tm-acct-menu');
  const box = await menu.boundingBox();
  expect((box?.y ?? 0) + (box?.height ?? 999)).toBeLessThanOrEqual(330);
  const signOut = menu.getByRole('button', { name: 'Sign out', exact: true });
  await signOut.scrollIntoViewIfNeeded();
  await expect(signOut).toBeInViewport({ ratio: 1 });
});

test('an organizer who plays has both tabs, opens on the match being played, and keeps the tab in the address', async ({
  page
}) => {
  await mockDashboard(page, { ...ME, role: 'community' }, [SUMMARY]);
  await page.goto('/');
  const tabs = page.locator('.tm-dash-tabs');
  await expect(tabs.getByRole('tab')).toHaveText(['Playing1', 'Organizing']);
  // The count is read with its meaning, not run into the tab's name.
  await expect(tabs.getByRole('tab', { name: 'Playing · 1 live', exact: true })).toBeVisible();
  // The tabs name the page on a wide screen; the heading is there for assistive tech all the same.
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Playing');
  await expect(tabs.getByRole('tab', { name: /Playing/ })).toHaveAttribute('aria-selected', 'true');
  await tabs.getByRole('tab', { name: 'Organizing' }).click();
  await expect(page).toHaveURL(/:\d+\/\?tab=organizing$/);
  await expect(page.getByRole('button', { name: 'Start an event' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Thursday Locals' })).toHaveAttribute('href', '/host/OWNED1');
  await page.reload();
  await expect(tabs.getByRole('tab', { name: 'Organizing' })).toHaveAttribute('aria-selected', 'true');
});

test('on a phone the dashboard’s tabs move to a bar along the bottom, and the heading names the open one @mobileOnly', async ({
  page
}) => {
  await mockDashboard(page, { ...ME, role: 'community' }, [SUMMARY]);
  await page.goto('/?tab=organizing');
  await expect(page.locator('.tm-dash-tabs')).toBeHidden();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Organizing');
  const bar = page.locator('.tm-tabbar');
  await expect(bar).toBeVisible();
  const box = await bar.boundingBox();
  const viewport = page.viewportSize();
  expect(Math.round((box?.y ?? 0) + (box?.height ?? 0))).toBe(viewport?.height);
  // Scrolled to the end, the site's foot clears the bar.
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const foot = await page.getByRole('button', { name: /mode$/ }).boundingBox();
  expect((foot?.y ?? 0) + (foot?.height ?? 0)).toBeLessThanOrEqual(box?.y ?? 0);
  await bar.getByRole('tab', { name: /Playing/ }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Playing');
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  // The same tab list as the console's bar, the arrow keys and all.
  const list = page.getByRole('tablist', { name: 'Dashboard' });
  await expect(list.getByRole('tab', { name: /Playing/ })).toHaveAttribute('aria-controls', 'tm-dash-panel');
  await list.getByRole('tab', { selected: true }).focus();
  await page.keyboard.press('End');
  await expect(list.getByRole('tab', { name: 'Organizing' })).toBeFocused();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Organizing');
  await expect(page.getByRole('tabpanel', { name: 'Organizing' })).toBeVisible();
});

test('a player whose Application is pending has the Organizing tab, which a reload keeps, with where it stands', async ({
  page
}) => {
  await mockDashboard(page, ME);
  await page.route('**/api/applications/mine', route =>
    route.fulfill({
      json: {
        application: {
          id: 'app-1',
          status: 'pending',
          explanation: '',
          createdAt: 0,
          decidedAt: null,
          note: null,
          store: null
        },
        eligible: { profile: true, email: true }
      }
    })
  );
  await page.goto('/?tab=organizing');
  await expect(page.locator('.tm-dash-tabs').getByRole('tab', { name: 'Organizing' })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await expect(page.locator('.tm-applicant-line')).toHaveText('Application pending');
});

test('on a phone, a pending Application’s words start the line under Organizing @mobileOnly', async ({ page }) => {
  await mockDashboard(page, ME);
  await page.route('**/api/applications/mine', route =>
    route.fulfill({
      json: {
        application: {
          id: 'app-1',
          status: 'pending',
          explanation: '',
          createdAt: 0,
          decidedAt: null,
          note: null,
          store: null
        },
        eligible: { profile: true, email: true }
      }
    })
  );
  await page.goto('/?tab=organizing');
  const words = page.locator('.tm-applicant-words');
  await expect(words).toHaveText('Application pending');
  const heading = await page.getByRole('heading', { name: 'Organizing', level: 1 }).boundingBox();
  const line = await words.boundingBox();
  expect(Math.abs((line?.x ?? 0) - (heading?.x ?? -9))).toBeLessThanOrEqual(1);
});

test('the dashboard’s tabs move with the arrow keys, and name the panel they open', async ({ page }) => {
  await mockDashboard(page, { ...ME, role: 'community' }, [SUMMARY]);
  await page.goto('/');
  const tabs = page.locator('.tm-dash-tabs');
  await tabs.getByRole('tab', { selected: true }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(tabs.getByRole('tab', { name: 'Organizing' })).toBeFocused();
  await expect(page).toHaveURL(/tab=organizing/);
  await expect(page.getByRole('tabpanel', { name: 'Organizing' })).toBeVisible();
  await page.keyboard.press('Home');
  await expect(tabs.getByRole('tab', { name: /Playing/ })).toBeFocused();
});
