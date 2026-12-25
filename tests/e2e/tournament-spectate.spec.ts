/**
 * Spectating against mocked functions: the public page narrows its pairings
 * to the tables still playing, to one deck, or to the players this device
 * follows, and a stream overlay shows one table on a transparent page. The
 * data is the hand-written mid-event .tdf fixture, run through the same
 * public-view code the function uses.
 */

import { readFileSync } from 'node:fs';
import { expect, type Page } from '@playwright/test';
import { expectAccessible } from './a11y';
import { test } from './network-guard';

import { parseTdf } from '../../shared/tournament/tdf';
import {
  assignKeys,
  DEFAULT_SETTINGS,
  publicDecks,
  publicDivisions,
  publicTournament,
  type TournamentView
} from '../../shared/tournament/view';

const CODE = 'WATCHR';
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
  decks: publicDecks({ '7200001': 'Gardevoir ex' }, keys),
  settings: { ...DEFAULT_SETTINGS, deckVisibility: 'always' },
  viewer: { role: null, me: null, via: null, signedIn: false }
};
const round = VIEW.tournament.pods[0]?.rounds.at(-1);
const matches = round?.matches ?? [];
const playing = matches.filter(m => m.p2 !== null && m.outcome === 'pending');

async function mockApi(page: Page, view: TournamentView = VIEW) {
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/me') {
      return route.fulfill({ json: { user: null, providers: [] } });
    }
    return url.searchParams.has('since') ? route.fulfill({ status: 204 }) : route.fulfill({ json: view });
  });
}

const NOW = Date.UTC(2026, 9, 3, 16);

/** The round a minute past its time at NOW, every table with two players given five minutes more. */
function extendedView(): TournamentView {
  const pod = VIEW.tournament.pods[0]!;
  const latest = pod.rounds.at(-1)!;
  const extended = {
    ...latest,
    status: 'started' as const,
    startTime: '10/03/2026 15:00:00',
    clockStartedAt: NOW - 120_000,
    timeLeft: 60,
    matches: latest.matches.map(m => (m.p2 ? { ...m, timeExtension: { seconds: 300, reason: '' } } : m))
  };
  return {
    ...VIEW,
    tournament: { ...VIEW.tournament, pods: [{ ...pod, rounds: [...pod.rounds.slice(0, -1), extended] }] }
  };
}

test('a cold event load resolves named archetype icons without opening a deck picker @mobile', async ({ page }) => {
  await mockApi(page);
  await page.route('**/archetype-icons.json', route =>
    route.fulfill({ json: { 'Gardevoir ex': ['gardevoir', 'kirlia'] } })
  );
  await page.route('**/pokemon-sprites/gen9/*.png', route =>
    route.fulfill({
      contentType: 'image/png',
      body: readFileSync(new URL('../../static/img/substitute.png', import.meta.url))
    })
  );
  await page.goto(`/t/${CODE}`);
  const deck = page.locator('.tm-deck[title="Gardevoir ex"]').first();
  await expect(deck.locator('img')).toHaveCount(2);
  await expect(deck.locator('img').first()).toHaveAttribute('src', /\/gardevoir\.png$/);
  await expect(deck.locator('img').last()).toHaveAttribute('src', /\/kirlia\.png$/);
});

test('a deck the icon map doesn’t know stands as the Substitute doll, not as no deck', async ({ page }) => {
  const decks = publicDecks(
    { '7200001': 'Gardevoir ex', [tdf.players.find(player => player.id !== '7200001')?.id ?? '']: 'Rogue Brew' },
    keys
  );
  await mockApi(page, { ...VIEW, decks });
  await page.route('**/archetype-icons.json', route =>
    route.fulfill({ json: { 'Gardevoir ex': ['gardevoir', 'kirlia'] } })
  );
  await page.goto(`/t/${CODE}`);
  const rogue = page.locator('.tm-deck[title="Rogue Brew"]').first();
  await expect(rogue.locator('img')).toHaveAttribute('src', '/img/substitute.png');
  // A player who reported nothing still shows no icon.
  await expect(page.locator('.tm-matches .tm-deck')).toHaveCount(2);
});

test('an icon map that failed once is asked for again by the next deck drawn', async ({ page }) => {
  await mockApi(page);
  let up = false;
  let asks = 0;
  await page.route('**/archetype-icons.json', route => {
    asks += 1;
    return up ? route.fulfill({ json: { 'Gardevoir ex': ['gardevoir', 'kirlia'] } }) : route.abort('failed');
  });
  await page.goto(`/t/${CODE}`);
  await expect(page.locator('.tm-matches .tm-deck[title="Gardevoir ex"]')).toBeVisible();
  await expect.poll(() => asks).toBeGreaterThan(0);
  await page.waitForTimeout(500);
  expect(asks, 'a failure is not asked again in a loop').toBeLessThan(4);
  up = true;
  await page.getByRole('tab', { name: 'Standings', exact: true }).click();
  await expect(page.locator('.tm-standings .tm-deck[title="Gardevoir ex"] img')).toHaveCount(2);
});

/** A browser that refuses the page its storage. */
const denyStorage = (page: Page) =>
  page.addInitScript(() => {
    for (const key of ['localStorage', 'sessionStorage']) {
      Object.defineProperty(window, key, {
        get() {
          throw new DOMException('Denied', 'SecurityError');
        }
      });
    }
  });

test('following a player holds for the visit where the browser refuses storage', async ({ page }) => {
  await denyStorage(page);
  await mockApi(page);
  await page.goto(`/t/${CODE}`);
  await page.locator('.tm-matches .tm-seat-link').first().click();
  const sheet = page.getByRole('dialog');
  await sheet.getByRole('button', { name: 'Follow', exact: true }).click();
  await expect(sheet.getByRole('button', { name: 'Following' })).toHaveAttribute('aria-pressed', 'true');
  await sheet.getByRole('button', { name: 'Close' }).click();
  await expect(page.getByRole('radio', { name: 'Following 1' })).toBeVisible();
});

test('the big screen draws, and keeps its speed, where the browser refuses storage', async ({ page }) => {
  await denyStorage(page);
  await mockApi(page);
  await page.goto(`/t/${CODE}?screen=1`);
  await expect(page.locator('.tm-screen-tables li').first()).toBeVisible();
  await page.keyboard.press('s');
  await expect(page.getByRole('radio', { name: 'Moderate' })).toHaveAttribute('aria-checked', 'true');
});

test('the player sheet dims the page in dark mode too, and floats over it', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await mockApi(page);
  await page.goto(`/t/${CODE}`);
  await page.locator('.tm-matches .tm-seat-link').first().click();
  await expect(page.getByRole('dialog')).toBeVisible();
  // One scrim for every modal layer: black at 45%, never the page's own pale ink.
  expect(await page.locator('.tm-scrim').evaluate(el => getComputedStyle(el).backgroundColor)).toBe(
    'rgba(0, 0, 0, 0.45)'
  );
  expect(await page.locator('.tm-sheet').evaluate(el => getComputedStyle(el).boxShadow)).not.toBe('none');
});

test('a spectator narrows the pairings to the tables playing, one deck, or the players they follow @mobile', async ({
  page
}) => {
  await mockApi(page);
  await page.goto(`/t/${CODE}`);
  const rows = page.locator('.tm-matches tbody tr:not(.tm-group-row)');
  await expect(rows).toHaveCount(matches.length);
  // The tables still playing lead under their own heading, on a phone too.
  const groups = page.locator('.tm-matches .tm-group-row');
  await expect(groups).toHaveText([`In progress · ${playing.length}`, `Done · ${matches.length - playing.length}`]);
  // Each heading spans its table, on a phone as on a desktop.
  const width = (selector: string) =>
    page
      .locator(selector)
      .first()
      .evaluate(el => el.getBoundingClientRect().width);
  expect(await width('.tm-matches .tm-group-row th')).toBe(await width('.tm-matches tbody'));
  if (test.info().project.name === 'mobile') {
    // A phone has the heading in place of In progress, and the deck filter on a row of its own.
    await expect(page.getByRole('radio', { name: 'In progress' })).toBeHidden();
    await page.getByRole('combobox', { name: 'Deck' }).selectOption('Gardevoir ex');
    await expect(rows).toHaveCount(1);
    await page.getByRole('combobox', { name: 'Deck' }).selectOption('');
  } else {
    await page.getByRole('radio', { name: 'In progress' }).click();
    await expect(rows).toHaveCount(playing.length);
    await page.getByRole('radio', { name: 'All', exact: true }).click();
    const deck = page.getByRole('combobox', { name: 'Deck' });
    await expect(deck).not.toHaveClass(/\bis-on\b/);
    await deck.selectOption('Gardevoir ex');
    await expect(rows).toHaveCount(1);
    // A filter that narrows the pairings says so on its face.
    await expect(deck).toHaveClass(/\bis-on\b/);
    await deck.selectOption('');
    await expect(rows).toHaveCount(matches.length);
    await expect(deck).not.toHaveClass(/\bis-on\b/);
  }

  await expect(page.getByRole('radio', { name: /^Following/ })).toHaveCount(0);
  await rows.last().getByRole('button').first().click();
  const sheet = page.getByRole('dialog');
  await sheet.getByRole('button', { name: 'Follow' }).click();
  await expect(sheet.getByRole('button', { name: 'Following' })).toHaveAttribute('aria-pressed', 'true');
  await sheet.getByRole('button', { name: 'Close' }).click();
  await page.getByRole('radio', { name: 'Following 1' }).click();
  await expect(rows).toHaveCount(1);
  // A search that leaves no tables says so instead of leaving a bare head.
  await page.getByRole('searchbox', { name: 'Find a player' }).fill('Nobody by this name');
  await expect(rows).toHaveText(['No tables match.']);
  await page.getByRole('searchbox', { name: 'Find a player' }).fill('');
  await page.reload();
  await expect(page.getByRole('radio', { name: 'Following 1' })).toBeVisible();
});

test('a stream overlay shows one table on a transparent page, and says when it is not in play', async ({ page }) => {
  await mockApi(page);
  const [first] = playing;
  await page.goto(`/t/${CODE}?stream=table&table=${first?.table ?? 1}`);
  const bar = page.locator('.tm-stream-bar');
  await expect(bar.locator('.tm-stream-seat')).toHaveCount(2);
  await expect(bar).toContainText(`Table ${first?.table ?? 1}`);
  await expect(page.locator('.site-head')).toHaveCSS('display', 'none');
  const background = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(background).toBe('rgba(0, 0, 0, 0)');
  await page.goto(`/t/${CODE}?stream=table&table=99`);
  await expect(page.locator('.tm-stream-bar')).toHaveText('Table 99 is not in play');
});

test('the stream counts its table’s extra time, and its clock stops once the table has a result', async ({ page }) => {
  await page.clock.install({ time: NOW });
  await mockApi(page, extendedView());
  const [open] = playing;
  await page.goto(`/t/${CODE}?stream=table&table=${open?.table ?? 1}`);
  const clock = page.locator('.tm-stream-clock');
  // A minute over the round, with five minutes more: about four left at the table, not time called.
  await expect(clock).toHaveText(/^[34]:\d\d$/);
  await expect(clock).not.toHaveClass(/is-over/);
  await expect(page.locator('.tm-stream-mid')).toContainText('+5 min');
  const decided = matches.find(m => m.p2 !== null && m.outcome !== 'pending');
  await page.goto(`/t/${CODE}?stream=table&table=${decided?.table ?? 1}`);
  await expect(page.locator('.tm-stream-mark')).toHaveCount(2);
  await expect(clock).toHaveCount(0);
});

test('the big screen counts down the tables on extra time once the round’s time is out', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.clock.install({ time: NOW });
  await mockApi(page, extendedView());
  await page.goto(`/t/${CODE}?screen=1`);
  await expect(page.locator('.tm-screen-mid .tm-screen-extra')).toHaveCount(playing.length);
  // A minute over the round, with five more: about four left at each table, then that it is over.
  await expect(page.locator('.tm-screen-mid .tm-screen-extra').first()).toHaveText(/^\+[34]:\d\d$/);
  // Time is called in words, not by a minus sign: the face says so, the caption says when.
  await expect(page.locator('.tm-screen-big-clock').getByRole('timer')).toHaveText('Time');
  await expect(page.locator('.tm-screen-big-clock p')).toHaveText(
    new RegExp(`^Called 1:\\d\\d ago · ${playing.length} tables on extra time$`)
  );
  await page.clock.fastForward(5 * 60_000);
  await expect(page.locator('.tm-screen-mid .tm-screen-extra').first()).toHaveText('Extra time over');
});

test('a paused stream clock says so in words', async ({ page }) => {
  const view = extendedView();
  const latest = view.tournament.pods[0]!.rounds.at(-1)!;
  Object.assign(latest, { clockStartedAt: null, timeLeft: 725 });
  await mockApi(page, view);
  await page.goto(`/t/${CODE}?stream=table&table=${playing[0]?.table ?? 1}`);
  await expect(page.locator('.tm-stream-clock')).toHaveText('Paused · 17:05');
});

test('mid-round the hero leaves out when the event last changed, which the clock already answers', async ({ page }) => {
  const updatedAt = Date.UTC(2026, 9, 3, 15, 41);
  await mockApi(page, { ...VIEW, updatedAt });
  await page.goto(`/t/${CODE}`);
  await expect(page.locator('.tm-public .tm-status')).toBeVisible();
  await expect(page.getByText(/^Updated /)).toHaveCount(0);
  const pod = VIEW.tournament.pods[0]!;
  const latest = pod.rounds.at(-1)!;
  const decided = { ...latest, matches: latest.matches.map(m => (m.p2 ? { ...m, outcome: 'p1' as const } : m)) };
  await page.unroute('**/api/**');
  await mockApi(page, {
    ...VIEW,
    updatedAt,
    tournament: { ...VIEW.tournament, pods: [{ ...pod, rounds: [...pod.rounds.slice(0, -1), decided] }] }
  });
  await page.reload();
  await expect(page.getByText(/^Updated /)).toHaveCount(1);
});

test('In progress, once every table has a result, says so instead of leaving a bare head', async ({ page }) => {
  const pod = VIEW.tournament.pods[0]!;
  const latest = pod.rounds.at(-1)!;
  const decided = { ...latest, matches: latest.matches.map(m => (m.p2 ? { ...m, outcome: 'p1' as const } : m)) };
  await mockApi(page, {
    ...VIEW,
    tournament: { ...VIEW.tournament, pods: [{ ...pod, rounds: [...pod.rounds.slice(0, -1), decided] }] }
  });
  await page.goto(`/t/${CODE}`);
  await page.getByRole('radio', { name: 'In progress' }).click();
  await expect(page.locator('.tm-matches tbody tr')).toHaveText(['Every table has a result.']);
});

test('In progress with a search that finds nobody says no tables match, not that every table has a result', async ({
  page
}) => {
  await mockApi(page);
  await page.goto(`/t/${CODE}`);
  await page.getByRole('radio', { name: 'In progress' }).click();
  await page.getByRole('searchbox', { name: 'Find a player' }).fill('Nobody by this name');
  await expect(page.locator('.tm-matches tbody tr')).toHaveText(['No tables match.']);
});

test('a stream bar is sized for a broadcast inside title-safe, and a producer can scale it', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await mockApi(page);
  const table = playing[0]?.table ?? 1;
  await page.goto(`/t/${CODE}?stream=table&table=${table}`);
  const size = (selector: string) =>
    page
      .locator(selector)
      .first()
      .evaluate(el => parseFloat(getComputedStyle(el).fontSize));
  await expect(page.locator('.tm-stream-bar')).toBeVisible();
  expect(await size('.tm-stream-name')).toBe(40);
  expect(await size('.tm-stream-detail')).toBe(24);
  expect(await size('.tm-stream-round')).toBe(24);
  const bottom = await page.locator('.tm-stream').evaluate(el => parseFloat(getComputedStyle(el).paddingBottom));
  expect(bottom).toBeGreaterThanOrEqual(54);
  await page.goto(`/t/${CODE}?stream=table&table=${table}&scale=1.5`);
  await expect(page.locator('.tm-stream-bar')).toBeVisible();
  expect(await size('.tm-stream-name')).toBe(60);
});

/** Where a cell's text starts, past any padding before it. */
const textStart = (page: Page, cell: string) =>
  page.locator(cell).evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return Math.round(range.getBoundingClientRect().left);
  });
/** The font size of every visible text field on the page, which iOS zooms into below 16px. */
const fieldSizes = (page: Page) =>
  page
    .locator('main :is(input:not([type=checkbox], [type=radio]), select, textarea):visible')
    .evaluateAll(fields => fields.map(field => getComputedStyle(field).fontSize));

test.describe('on a phone held sideways', () => {
  test.use({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true });

  test('fields stay at 16px, so focusing one doesn’t zoom the page', async ({ page }) => {
    await mockApi(page);
    await page.goto(`/t/${CODE}`);
    await expect(page.locator('.tm-matches tbody tr').first()).toBeVisible();
    const sizes = await fieldSizes(page);
    expect(sizes.length).toBeGreaterThan(0);
    expect(new Set(sizes)).toEqual(new Set(['16px']));
  });

  test('the head, the page and the footer clear a notch at the side', async ({ page, context }) => {
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, left: 47, right: 47, bottom: 21 } });
    await mockApi(page);
    await page.goto(`/t/${CODE}`);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    const edges = await page.evaluate(() =>
      ['.site-head-row > :first-child', '.site-head-row > :last-child', 'main h1', '.site-footer a'].map(selector => {
        const box = document.querySelector(selector)!.getBoundingClientRect();
        return Math.min(box.left, innerWidth - box.right);
      })
    );
    expect(Math.min(...edges)).toBeGreaterThanOrEqual(47);
  });

  test('the viewer’s own table is tinted as one row, not cell by cell', async ({ page }) => {
    await mockApi(page, { ...VIEW, viewer: { role: null, me: matches[0]!.p1, via: 'claim', signedIn: true } });
    await page.goto(`/t/${CODE}`);
    const mine = page.locator('.tm-matches tr.is-me');
    await expect(mine).toBeVisible();
    const fills = await mine.evaluate(row => ({
      row: getComputedStyle(row).backgroundColor,
      cells: [...row.children].map(cell => getComputedStyle(cell).backgroundColor)
    }));
    expect(fills.row).not.toBe('rgba(0, 0, 0, 0)');
    expect(new Set(fills.cells)).toEqual(new Set(['rgba(0, 0, 0, 0)']));
  });

  test('without a notch the footer starts where the head and the page do', async ({ page }) => {
    await mockApi(page);
    await page.goto(`/t/${CODE}`);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    const lefts = await page.evaluate(() =>
      ['.site-head-row > :first-child', 'main h1', '.site-footer a'].map(selector =>
        Math.round(document.querySelector(selector)!.getBoundingClientRect().left)
      )
    );
    expect(new Set(lefts).size).toBe(1);
  });

  test('the player sheet keeps its close and its answers clear of a notch at the side', async ({ page, context }) => {
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, left: 47, right: 47, bottom: 21 } });
    await mockApi(page);
    await page.goto(`/t/${CODE}`);
    await page.locator('.tm-matches .tm-seat-link').first().click();
    const sheet = page.locator('.tm-sheet');
    // The sheet slides in; its resting place is what is measured.
    await sheet.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
    const rights = await sheet
      .getByRole('button')
      .evaluateAll(buttons => buttons.map(button => innerWidth - button.getBoundingClientRect().right));
    expect(rights.length).toBeGreaterThan(0);
    expect(Math.min(...rights)).toBeGreaterThanOrEqual(47);
  });

  test('a tap while the player sheet slides in closes it only outside where it will rest', async ({ page }) => {
    await mockApi(page);
    await page.goto(`/t/${CODE}`);
    // Slowed, so both taps land while the sheet is still on its way in.
    await page.addStyleTag({ content: '.tm-sheet { animation-duration: 60s !important; }' });
    const link = page.locator('.tm-matches .tm-seat-link').first();
    const sheet = page.locator('.tm-sheet');
    await link.click();
    const rest = await sheet.evaluate(el => ({ x: (el as HTMLElement).offsetLeft, y: (el as HTMLElement).offsetTop }));
    await page.mouse.click(rest.x + 5, rest.y + 5);
    await expect(sheet).toBeVisible();
    await page.mouse.click(5, 5);
    await expect(sheet).toHaveCount(0);
  });

  test('the player sheet’s figures each fit their own cell beside a notch', async ({ page, context }) => {
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, left: 47, right: 47, bottom: 21 } });
    await mockApi(page);
    await page.goto(`/t/${CODE}`);
    await page.locator('.tm-matches .tm-seat-link').first().click();
    const figures = page.locator('.tm-sheet-stats dd');
    await expect(figures).toHaveCount(4);
    const spilled = await figures.evaluateAll(all => all.filter(dd => dd.scrollWidth > dd.clientWidth).length);
    expect(spilled).toBe(0);
  });

  test('a group’s heading and a search that finds nobody span the pairings', async ({ page }) => {
    await mockApi(page);
    await page.goto(`/t/${CODE}`);
    const width = (row: string) =>
      page
        .locator(row)
        .first()
        .locator('> *')
        .evaluate(el => el.clientWidth);
    const box = await page.locator('.tm-matches').evaluate(el => el.clientWidth);
    expect(await width('.tm-group-row')).toBeGreaterThan(box - 4);
    await page.getByRole('searchbox', { name: 'Find a player' }).fill('Nobody by this name');
    expect(await width('.tm-empty-row')).toBeGreaterThan(box - 4);
  });

  test('a bye starts where the names above it do, with decks shown or not', async ({ page }) => {
    for (const view of [VIEW, { ...VIEW, decks: {} }]) {
      await mockApi(page, view);
      await page.goto(`/t/${CODE}`);
      const name = await textStart(page, '.tm-matches .tm-seat .tm-name >> nth=0');
      expect(await textStart(page, '.tm-matches td.tm-seat > .muted-cell')).toBe(name);
    }
  });
});

test.describe('on a 640px phone held sideways', () => {
  test.use({ viewport: { width: 640, height: 360 }, hasTouch: true, isMobile: true });

  test('the tabs’ rule runs to the screen’s edges past a notch, their first word where the page starts', async ({
    page,
    context
  }) => {
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, left: 47, right: 47, bottom: 21 } });
    await mockApi(page);
    await page.goto(`/t/${CODE}`);
    const tabs = page.getByRole('tablist');
    const box = await tabs.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return { left: rect.left, right: innerWidth - rect.right };
    });
    expect(box).toEqual({ left: 0, right: 0 });
    expect(await textStart(page, '.tabs > :first-child')).toBe(await textStart(page, 'main h1'));
  });

  test('the player sheet keeps its name and answers clear of a notch at either side', async ({ page, context }) => {
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, left: 47, right: 47, bottom: 21 } });
    await mockApi(page);
    await page.goto(`/t/${CODE}`);
    await page.locator('.tm-matches .tm-seat-link').first().click();
    const edges = await page
      .locator('.tm-sheet')
      .locator('h2, button')
      .evaluateAll(all =>
        all.map(el => {
          const box = el.getBoundingClientRect();
          return Math.min(box.left, innerWidth - box.right);
        })
      );
    expect(edges.length).toBeGreaterThan(1);
    expect(Math.min(...edges)).toBeGreaterThanOrEqual(47);
  });
});

test('a player picking the latest round again follows the next one when it posts', async ({ page }) => {
  const pod = VIEW.tournament.pods[0]!;
  const latest = pod.rounds.at(-1)!;
  const next = {
    ...latest,
    number: latest.number + 1,
    matches: latest.matches.map(m => ({ ...m, outcome: 'pending' as const }))
  };
  let view = VIEW;
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/me') {
      return route.fulfill({ json: { user: null, providers: [] } });
    }
    return route.fulfill({ json: view });
  });
  await page.goto(`/t/${CODE}`);
  const picker = page.getByRole('combobox', { name: 'Round', exact: true });
  await expect(picker).toHaveValue(String(latest.number));
  await page.getByRole('button', { name: 'Previous round' }).click();
  await expect(picker).toHaveValue(String(latest.number - 1));
  await page.getByRole('button', { name: 'Next round' }).click();
  await expect(picker).toHaveValue(String(latest.number));
  view = {
    ...VIEW,
    version: VIEW.version + 1,
    tournament: { ...VIEW.tournament, pods: [{ ...pod, rounds: [...pod.rounds, next] }] }
  };
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(picker).toHaveValue(String(next.number));
});

test('the standings mark the viewer’s own row, and say so when a search finds nobody', async ({ page }) => {
  const me = matches[0]!.p1;
  await mockApi(page, { ...VIEW, viewer: { role: null, me, via: 'claim', signedIn: true } });
  await page.goto(`/t/${CODE}?tab=standings`);
  await expect(page.locator('.tm-standings tr.is-me .tm-flag.is-you')).toHaveText('You');
  await page.getByRole('searchbox', { name: 'Find a player' }).fill('nobody by this name');
  await expect(page.locator('.tm-standings .tm-empty-row')).toHaveText('No players match.');
});

test('a phone’s standings show a Dropped beside the name, inside the cell, under a long deck @mobile', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 760 });
  const [player] = tdf.players;
  const dropped = { ...tdf, players: tdf.players.map(p => (p === player ? { ...p, droppedAfter: 1 } : p)) };
  const tournament = publicTournament(dropped, keys);
  const decks = publicDecks({ [player!.id]: 'Raging Bolt ex Ogerpon ex Teal Mask' }, keys);
  await mockApi(page, { ...VIEW, tournament, decks });
  await page.goto(`/t/${CODE}?tab=standings`);
  const who = page.locator('.tm-standings tr').filter({ hasText: player!.lastName }).locator('.tm-who');
  await expect(who.locator('.tm-who-name .tm-flag')).toHaveText('Dropped');
  // The flag and the deck under it end inside the cell rather than past it.
  const fits = await who.evaluate(cell => {
    const flag = cell.querySelector('.tm-flag')!.getBoundingClientRect();
    const sub = cell.querySelector('.tm-who-sub')!;
    return sub.scrollWidth <= sub.clientWidth && flag.right <= cell.getBoundingClientRect().right;
  });
  expect(fits).toBe(true);
});

test('a 320px phone’s standings show a long language’s Dropped whole beside or under the name @mobileOnly', async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const [player] = tdf.players;
  const dropped = { ...tdf, players: tdf.players.map(p => (p === player ? { ...p, droppedAfter: 1 } : p)) };
  const tournament = publicTournament(dropped, keys);
  const decks = publicDecks({ [player!.id]: 'Raging Bolt ex Ogerpon ex' }, keys);
  await mockApi(page, { ...VIEW, tournament, decks });
  await page.goto(`/t/${CODE}?tab=standings&lang=de`);
  const line = page.locator('.tm-standings tr').filter({ hasText: player!.lastName }).locator('.tm-who-name');
  await expect(line.locator('.tm-flag')).toHaveText('Ausgestiegen');
  // The flag ends inside the line, not cut off by it.
  const over = await line.evaluate(node => {
    const flag = node.querySelector('.tm-flag')!.getBoundingClientRect();
    return flag.right - node.getBoundingClientRect().right;
  });
  expect(over).toBeLessThanOrEqual(0);
});

test('a phone’s deck stats keep the win rate in the box beside a long deck name @mobile', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const decks = publicDecks({ [tdf.players[0]!.id]: 'Raging Bolt ex Ogerpon ex Teal Mask' }, keys);
  await mockApi(page, { ...VIEW, decks });
  await page.goto(`/t/${CODE}?lang=fr`);
  await page.getByRole('tab', { name: 'Decks' }).click();
  const box = page.locator('.tm-deck-stats');
  await expect(box.getByRole('columnheader', { name: 'Taux de victoire' })).toBeVisible();
  // No column runs past the box's edge for a sideways scroll to reveal.
  expect(await box.evaluate(wrap => wrap.scrollWidth <= wrap.clientWidth)).toBe(true);
});

test('the deck stats’ last deck shows its whole focus ring inside the box', async ({ page }) => {
  await mockApi(page);
  await page.goto(`/t/${CODE}`);
  await page.getByRole('tab', { name: 'Decks' }).click();
  const last = page.locator('.tm-deck-stats .tm-deck-link').last();
  await last.focus();
  await page.keyboard.press('Shift');
  // The ring, as drawn round the link, against the box that clips it.
  const over = await last.evaluate(link => {
    const style = getComputedStyle(link);
    const reach = parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth);
    const box = (link.closest('.tm-deck-stats') as HTMLElement).getBoundingClientRect();
    return link.getBoundingClientRect().bottom + reach - (box.bottom - 1);
  });
  expect(over).toBeLessThanOrEqual(0);
});

test('a phone’s standings show a name longer than its column whole @mobile', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const [player] = tdf.players;
  const long = {
    ...tdf,
    players: tdf.players.map(p => (p === player ? { ...p, lastName: 'Wolfeschlegelsteinhausen' } : p))
  };
  await mockApi(page, { ...VIEW, tournament: publicTournament(long, keys) });
  await page.goto(`/t/${CODE}?tab=standings`);
  const name = page.locator('.tm-standings .tm-name').filter({ hasText: 'Wolfeschlegel' });
  await expect(name).toBeVisible();
  expect(await name.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test('a phone’s pairings show a name longer than its column whole @mobile', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const [player] = tdf.players;
  const long = {
    ...tdf,
    players: tdf.players.map(p => (p === player ? { ...p, lastName: 'Wolfeschlegelsteinhausen' } : p))
  };
  await mockApi(page, { ...VIEW, tournament: publicTournament(long, keys) });
  await page.goto(`/t/${CODE}`);
  const name = page.locator('.tm-matches .tm-name').filter({ hasText: 'Wolfeschlegel' });
  await expect(name).toBeVisible();
  expect(await name.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

for (const [where, tab] of [
  ['pairings', ''],
  ['standings', '?tab=standings']
] as const) {
  test(`a phone’s ${where} keep each word of the viewer’s own name whole beside You @mobileOnly`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    const meId = Object.keys(keys).find(id => keys[id] === playing[0]?.p1)!;
    const named = {
      ...tdf,
      players: tdf.players.map(p =>
        p.id === meId ? { ...p, firstName: 'Maximiliano', lastName: 'Hernández-Villanueva' } : p
      )
    };
    const me = keys[meId] ?? null;
    await mockApi(page, { ...VIEW, tournament: publicTournament(named, keys), viewer: { ...VIEW.viewer, me } });
    await page.goto(`/t/${CODE}${tab}`);
    const name = page.locator(`.tm-${where === 'pairings' ? 'matches' : 'standings'} .tm-name`, {
      hasText: 'Maximiliano'
    });
    await expect(name).toBeVisible();
    // Each word lays out on one line: a word split across two is a name squeezed by its flag.
    const split = await name.evaluate(el => {
      const text = el.firstChild as Text;
      const words = [...(text.data.matchAll(/[^\s-]+/g) as Iterable<RegExpMatchArray>)];
      return words.filter(word => {
        const range = document.createRange();
        range.setStart(text, word.index!);
        range.setEnd(text, word.index! + word[0].length);
        return range.getClientRects().length > 1;
      }).length;
    });
    expect(split).toBe(0);
  });
}

test('a pairing row a touch screen leaves under the finger is not tinted as if chosen @mobileOnly', async ({
  page
}) => {
  await mockApi(page, VIEW);
  await page.goto(`/t/${CODE}`);
  const row = page.locator('.tm-matches tbody tr:not(.tm-group-row)').first();
  await expect(row).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  // A phone keeps :hover on what was last tapped; stand in for that with the pointer.
  await row.hover();
  await expect(row).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
});

test('a footer link a touch screen leaves under the finger keeps its color @mobileOnly', async ({ page }) => {
  await mockApi(page, VIEW);
  await page.goto(`/t/${CODE}`);
  await page.addStyleTag({ content: '* { transition: none !important; }' });
  const link = page.locator('.site-footer-links a').first();
  const color = await link.evaluate(el => getComputedStyle(el).color);
  // A phone keeps :hover on what was last tapped; stand in for that with the pointer.
  await link.hover();
  await expect(link).toHaveCSS('color', color);
});

test('a phone’s footer links are each 48px tall, and no link’s tap reaches into another’s @mobileOnly', async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await mockApi(page, VIEW);
  await page.goto(`/t/${CODE}`);
  // Narrow enough to wrap them, as longer words in another language do.
  await page.addStyleTag({ content: '.site-footer-links { max-width: 140px; }' });
  // Each link's tap area: the link and what its ::before adds past its edges.
  const taps = await page.locator('.site-footer-links a').evaluateAll(links =>
    links.map(link => {
      const box = link.getBoundingClientRect();
      const tap = getComputedStyle(link, '::before');
      const [top, right, bottom, left] = [tap.top, tap.right, tap.bottom, tap.left].map(Number.parseFloat);
      return { h: box.height, t: box.top + top!, r: box.right - right!, b: box.bottom - bottom!, l: box.left + left! };
    })
  );
  expect(new Set(taps.map(tap => tap.t)).size, 'the links wrap onto more than one row').toBeGreaterThan(1);
  for (const [i, tap] of taps.entries()) {
    expect(tap.h).toBeGreaterThanOrEqual(48);
    for (const other of taps.slice(i + 1)) {
      const apart = tap.r <= other.l || other.r <= tap.l || tap.b <= other.t || other.b <= tap.t;
      expect(apart).toBe(true);
    }
  }
});

test('a phone’s player sheet shows an opponent’s name longer than its column whole @mobile', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const [player] = tdf.players;
  const long = {
    ...tdf,
    players: tdf.players.map(p => (p === player ? { ...p, lastName: 'Wolfeschlegelsteinhausen' } : p))
  };
  await mockApi(page, { ...VIEW, tournament: publicTournament(long, keys) });
  await page.goto(`/t/${CODE}`);
  const table = page.locator('.tm-matches tbody tr').filter({ hasText: 'Wolfeschlegel' }).first();
  await table.locator('.tm-seat-link').filter({ hasNotText: 'Wolfeschlegel' }).first().click();
  const name = page.locator('.tm-history .tm-name').filter({ hasText: 'Wolfeschlegel' }).first();
  await expect(name).toBeVisible();
  expect(await name.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test('a bye staff assigned reads as a bye in the pairings and on the player’s sheet, not as a missed round', async ({
  page
}) => {
  // P0 Master starts round 1 on an assigned bye (outcome 4).
  const earned = parseTdf(
    readFileSync(new URL('../fixtures/tdf/harness/earned-challenge/03-r1-paired.tdf', import.meta.url), 'utf8')
  );
  const earnedKeys = assignKeys(earned, {});
  await mockApi(page, {
    ...VIEW,
    tournament: publicTournament(earned, earnedKeys),
    divisions: publicDivisions(earned, earnedKeys, Date.UTC(2026, 9, 4)),
    decks: {}
  });
  await page.goto(`/t/${CODE}`);
  const row = page.locator('.tm-matches tbody tr', { hasText: 'P0 Master' });
  await expect(row).toContainText('Bye');
  await expect(row).not.toContainText('Missed round');
  await row.locator('.tm-seat-link', { hasText: 'P0 Master' }).click();
  await expect(page.getByRole('dialog')).toContainText('Bye');
  await expect(page.getByRole('dialog')).not.toContainText('Missed round');
});

test('on a phone a bye starts where the names above it do, with decks shown or not @mobileOnly', async ({ page }) => {
  for (const view of [VIEW, { ...VIEW, decks: {} }]) {
    await mockApi(page, view);
    await page.goto(`/t/${CODE}`);
    const name = await textStart(page, '.tm-matches .tm-seat .tm-name >> nth=0');
    expect(await textStart(page, '.tm-matches td.tm-seat > .muted-cell')).toBe(name);
  }
});

for (const tab of ['', '?tab=standings', '?tab=decklist']) {
  test(`the public event page${tab} meets WCAG 2.2 AA and fits the screen @mobile`, async ({ page }) => {
    await mockApi(page);
    await page.goto(`/t/${CODE}${tab}`);
    // The page's own rows: the shell it loads in already has a main.
    await expect(page.locator('main tbody tr').first()).toBeVisible();
    await expectAccessible(page);
  });
}
