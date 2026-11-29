/**
 * The top cut as a bracket, against mocked functions: the public page, the
 * console and the big screen keep the table by default and offer the bracket
 * once a cut has started; the public page keeps the choice in its address and
 * the big screen on the device. The event is built with the same shared
 * commands the functions apply.
 */

import { expect, type Page } from '@playwright/test';
import { test } from './network-guard';

import type { Command } from '../../shared/tournament/commands';
import { emptyTournament } from '../../shared/tournament/create';
import { regularRounds } from '../../shared/tournament/rounds';
import type { Tournament } from '../../shared/tournament/types';
import {
  assignKeys,
  DEFAULT_SETTINGS,
  publicDivisions,
  publicTournament,
  type TournamentView
} from '../../shared/tournament/view';
import type { Manage } from '../../src/lib/tournament/api';
import { manageOf, organizerMe, runCommands } from './console-fixture';
import { pendingResults } from '../__utils__/commands';
import { FOUR_PLAYER_ROUNDS, singleElimination } from '../__utils__/singleElimination';

const CODE = 'BRACKT';

/** Every open table of the latest round won by the player at seat one. */
const reportAll = (t: Tournament): Tournament => runCommands(t, ...pendingResults(t.pods[0]!));

/** Sixteen players through their scheduled Swiss rounds and the quarterfinals of a top 8, the semifinals not paired yet. */
function quarterfinalsPlayed(): Tournament {
  const adds: Command[] = Array.from({ length: 16 }, (_, i) => ({
    type: 'addPlayer',
    player: { firstName: `Player${i + 1}`, lastName: 'Test' }
  }));
  let t = runCommands(emptyTournament({ name: 'Bracket Cup' }), ...adds);
  for (let pod = t.pods[0]; pod && pod.rounds.length < regularRounds(t, pod); pod = t.pods[0]) {
    t = reportAll(runCommands(t, { type: 'pairRound', pod: 'masters' }));
  }
  return reportAll(runCommands(t, { type: 'startTopCut', pod: 'masters', size: 8 }));
}

const SETTINGS = { ...DEFAULT_SETTINGS, sanctioned: false };

async function mockPublic(page: Page, t: Tournament, settings = SETTINGS) {
  const keys = assignKeys(t, {});
  const view: TournamentView = {
    code: CODE,
    mode: 'swiss',
    version: 2,
    updatedAt: 0,
    tournament: publicTournament(t, keys, true),
    pending: [],
    reports: [],
    divisions: publicDivisions(t, keys, 0),
    decks: {},
    settings,
    viewer: { role: null, me: null, via: null, signedIn: false }
  };
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/me') {
      return route.fulfill({ json: { user: null, providers: [] } });
    }
    return url.searchParams.has('since') ? route.fulfill({ status: 204 }) : route.fulfill({ json: view });
  });
  return { keys, view };
}

test('the public page shows the top cut as a table, or as a bracket kept in its address @mobile', async ({ page }) => {
  await mockPublic(page, quarterfinalsPlayed());
  await page.goto(`/t/${CODE}`);
  await expect(page.locator('.tm-matches tbody tr')).toHaveCount(4);
  await page.getByRole('radio', { name: 'Bracket' }).click();
  await expect(page).toHaveURL(/view=bracket/);
  const bracket = page.getByRole('region', { name: 'Top cut bracket' });
  await expect(bracket.getByRole('heading')).toHaveText(['Quarterfinals', 'Semifinals', 'Final']);
  await expect(bracket.locator('.tm-bracket-col').first().locator('.tm-bracket-match')).toHaveCount(4);
  // The quarterfinal winners are through to semifinals not paired yet: seeds 1 and 4, 2 and 3.
  const semis = bracket.locator('.tm-bracket-col').nth(1);
  await expect(semis.locator('.tm-bracket-seed')).toHaveText(['1', '5', '3', '7']);
  await expect(semis.getByRole('group', { name: 'Not paired yet' })).toHaveCount(2);
  await expect(page.locator('.tm-matches')).toHaveCount(0);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, 'the bracket scrolls inside its box, not the page').toBeLessThanOrEqual(0);

  await page.reload();
  await expect(bracket).toBeVisible();
  await page.getByRole('radio', { name: 'Table', exact: true }).click();
  await expect(page).not.toHaveURL(/view=/);
  await expect(page.locator('.tm-matches tbody tr')).toHaveCount(4);
});

/** A bye for 1000001, who then beats 1000002, who beat 1000003. */
const threePlayerBracket = () =>
  singleElimination(3, [
    [
      ['1000001', null],
      ['1000002', '1000003']
    ],
    [['1000001', '1000002']]
  ]);

test('a single-elimination event reads as one bracket: its bye, no Swiss records, and places over the field @mobile', async ({
  page
}) => {
  const t = threePlayerBracket();
  t.players[2]!.birthDate = '02/27/2016';
  await mockPublic(page, t, { ...SETTINGS, sanctioned: true, finished: true });
  await page.goto(`/t/${CODE}?view=bracket`);
  await expect(page.getByText('Finished · 2 rounds')).toBeVisible();
  await page.getByRole('tab', { name: 'Pairings' }).click();
  const bye = page.getByRole('region', { name: 'Top cut bracket' }).getByRole('group', { name: 'Bye' });
  await expect(bye).toHaveCount(1);
  await expect(bye.getByText('To be decided')).toHaveCount(0);
  await page.getByRole('radio', { name: 'Table', exact: true }).click();
  await expect(page.locator('.tm-matches tbody tr')).toHaveCount(1);
  await expect(page.locator('.tm-matches')).not.toContainText('0-0-0');
  // One table over the whole field, each player at how far they went; the winner's line has no Swiss record.
  await page.getByRole('tab', { name: 'Standings' }).click();
  await expect(page.locator('.tm-standings th')).toHaveText(['Finish', 'Player']);
  await expect(page.locator('.tm-standings tbody td:first-child')).toHaveText(['Winner', 'Final', 'Semifinals']);
  await expect(page.locator('.tm-final')).not.toContainText('0-0-0');
  // The Junior who went out in round 1 reads the round, not first among Juniors, and no Swiss figures.
  await page.getByRole('button', { name: 'Fake 1000003' }).first().click();
  const sheet = page.getByRole('dialog');
  await expect(sheet).toContainText('Semifinals');
  await expect(sheet).not.toContainText(/in Juniors|Record|0-0-0/);
});

test('a Swiss round offers no bracket', async ({ page }) => {
  let t = runCommands(emptyTournament({ name: 'Swiss Only' }));
  t = runCommands(
    t,
    ...Array.from({ length: 8 }, (_, i): Command => ({
      type: 'addPlayer',
      player: { firstName: `Player${i + 1}`, lastName: 'Test' }
    })),
    { type: 'pairRound', pod: 'masters' }
  );
  await mockPublic(page, t);
  await page.goto(`/t/${CODE}?view=bracket`);
  await expect(page.locator('.tm-matches tbody tr')).toHaveCount(4);
  await expect(page.getByRole('radio', { name: 'Bracket' })).toHaveCount(0);
});

test('the big screen switches to the bracket with B, and remembers it', async ({ page }) => {
  await mockPublic(page, quarterfinalsPlayed());
  await page.goto(`/t/${CODE}?screen=1`);
  await expect(page.locator('.tm-screen-tables li')).toHaveCount(4);
  await page.keyboard.press('b');
  const bracket = page.locator('.tm-bracket.is-screen');
  await expect(bracket.locator('.tm-bracket-col')).toHaveCount(3);
  await expect(page.locator('.tm-screen-tables')).toHaveCount(0);
  // Sized for the room like the tables, by the screen's display font.
  const font = await page
    .locator('.tm-screen')
    .evaluate(el => parseFloat(getComputedStyle(el).getPropertyValue('--tm-display-font')));
  const size = await bracket.evaluate(el => parseFloat(getComputedStyle(el).fontSize));
  expect(size).toBeCloseTo(font * 1.1, 1);
  await page.reload();
  await expect(bracket).toBeVisible();
  await expect(page.getByRole('radio', { name: 'Bracket' })).toHaveAttribute('aria-checked', 'true');
});

async function mockConsole(page: Page, t: Tournament, extra: Partial<Manage> = {}) {
  const manage = manageOf(CODE, t, { settings: SETTINGS, ...extra });
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/me') {
      return route.fulfill({ json: organizerMe({ publicProfile: false, profileName: 'real' }) });
    }
    if (url.pathname === `/api/tournaments/${CODE}/manage`) {
      return url.searchParams.has('since') ? route.fulfill({ status: 204 }) : route.fulfill({ json: manage });
    }
    return route.fulfill({ status: 404, json: { error: 'Not found' } });
  });
}

test('the console looks at the top cut as a bracket, and enters results in the table', async ({ page }) => {
  await mockConsole(page, quarterfinalsPlayed());
  await page.goto(`/host/${CODE}`);
  await expect(page.locator('.tm-matches tbody tr')).toHaveCount(4);
  await page.getByRole('radio', { name: 'Bracket' }).click();
  await expect(page.getByRole('region', { name: 'Top cut bracket' }).locator('.tm-bracket-col')).toHaveCount(3);
  await expect(page.locator('.tm-matches')).toHaveCount(0);
  await page.getByRole('radio', { name: 'Table', exact: true }).click();
  await expect(page.locator('.tm-matches tbody tr')).toHaveCount(4);
});

test('on a phone the console’s Table and Bracket switch spans the box as the tables’ switch under it does @mobileOnly', async ({
  page
}) => {
  await mockConsole(page, quarterfinalsPlayed());
  await page.goto(`/host/${CODE}`);
  const width = (name: string) =>
    page.getByRole('radiogroup', { name, exact: true }).evaluate(el => el.getBoundingClientRect().width);
  await expect(page.getByRole('radio', { name: 'Bracket' })).toBeVisible();
  expect(await width('Show matches as')).toBe(await width('Show'));
});

test('a single-elimination player’s staff sheet has every round they played, and the console standings each Finish', async ({
  page
}) => {
  await mockConsole(page, threePlayerBracket());
  await page.route(`**/api/tournaments/${CODE}/penalty-notes`, route =>
    route.fulfill({ json: { entries: [], judges: [] } })
  );
  await page.goto(`/host/${CODE}`);
  await page.getByRole('tab', { name: 'Players', exact: true }).click();
  await page.getByRole('button', { name: '1000002, Fake' }).click();
  const sheet = page.getByRole('dialog');
  await expect(sheet.getByRole('row')).toHaveCount(3);
  await expect(sheet).not.toContainText('0-0-0');
  await page.keyboard.press('Escape');
  await page.getByRole('tab', { name: 'Standings', exact: true }).click();
  await expect(page.locator('.tm-standings th')).toHaveText(['Finish', 'Player']);
});

/** The three-player bracket with its final still to play: 1000003 is out, 1000001 and 1000002 are in it. */
function finalPlaying(): Tournament {
  const t = threePlayerBracket();
  t.pods[0]!.rounds[1]!.matches[0]!.outcome = 'pending';
  return t;
}

test('a player knocked out finds themselves out in the round they lost, not waiting to be paired @mobile', async ({
  page
}) => {
  const { keys, view } = await mockPublic(page, finalPlaying());
  await page.route(`**/api/tournaments/${CODE}/report`, route =>
    route.fulfill({ json: { candidates: [{ key: keys['1000003'], firstName: 'Fake', lastName: '1000003' }], view } })
  );
  await page.goto(`/t/${CODE}`);
  await page.getByLabel('Last name', { exact: true }).fill('1000003');
  await page.getByRole('button', { name: 'Find my match' }).click();
  await expect(page.locator('.tm-identify')).toContainText('Out in Semifinals');
  await page.getByRole('button', { name: 'Show table' }).click();
  const strip = page.getByRole('region', { name: 'Your match' });
  await expect(strip.locator('.tm-you-big')).toHaveText('Out inSemifinals');
  await expect(strip).not.toContainText('Not paired');
});

test('the console keeps a knocked-out player out of Active, flagged Out, with Out on their sheet', async ({ page }) => {
  await mockConsole(page, finalPlaying());
  await page.route(`**/api/tournaments/${CODE}/penalty-notes`, route =>
    route.fulfill({ json: { entries: [], judges: [] } })
  );
  await page.goto(`/host/${CODE}`);
  await page.getByRole('tab', { name: 'Players', exact: true }).click();
  const row = page.getByRole('row', { name: /1000003, Fake/ });
  await expect(row.locator('.tm-flag')).toHaveText('Out');
  await expect(row.locator('.tm-sq')).toHaveCount(1);
  await page.getByRole('radio', { name: 'Active' }).click();
  await expect(page.getByRole('button', { name: /^1000003, Fake/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^1000001, Fake/ })).toBeVisible();
  await page.getByRole('radio', { name: 'All' }).click();
  await page.getByRole('button', { name: '1000003, Fake' }).click();
  await expect(page.getByRole('dialog')).toContainText('Out · Semifinals');
});

test('once TOM has played out a single-elimination event, the console leads with End event, before the file controls', async ({
  page
}) => {
  await mockConsole(page, threePlayerBracket(), { mode: 'tom' });
  await page.goto(`/host/${CODE}`);
  const head = page.locator('.tm-tom-status');
  await expect(head.getByRole('button').first()).toHaveText('End event');
  await expect(head.getByRole('button', { name: 'Link .tdf file' })).toBeVisible();
  await head.getByRole('button', { name: 'End event' }).click();
  await expect(page.getByRole('dialog', { name: 'End the event?' })).toBeVisible();
});

test('while TOM is still playing the final, the console offers no End event in its head', async ({ page }) => {
  await mockConsole(page, finalPlaying(), { mode: 'tom' });
  await page.goto(`/host/${CODE}`);
  await expect(page.locator('.tm-tom-status').getByRole('button', { name: 'Upload .tdf' })).toBeVisible();
  await expect(page.locator('.tm-tom-status').getByRole('button', { name: 'End event' })).toHaveCount(0);
});

test('after a single-elimination event, a player sees their Finish, and the big screen ranks everyone by Finish', async ({
  page
}) => {
  const { keys, view } = await mockPublic(page, threePlayerBracket(), { ...SETTINGS, finished: true });
  view.viewer = { role: null, me: keys['1000003'] ?? null, via: 'claim', signedIn: false };
  await page.goto(`/t/${CODE}`);
  const strip = page.getByRole('region', { name: 'Your match' });
  await expect(strip.locator('.tm-you-big')).toHaveText('FinishSemifinals');
  await expect(strip).not.toContainText(/0-0-0|pts/);
  await page.goto(`/t/${CODE}?screen=1`);
  const table = page.locator('.tm-screen-standings');
  await expect(table.locator('th')).toHaveText(['Finish', 'Player']);
  await expect(table.locator('td.tm-screen-place')).toHaveText(['Winner', 'Final', 'Semifinals']);
});

test('a player never seated in a single-elimination event ended early sees a blank Finish, not a Swiss place', async ({
  page
}) => {
  const { keys, view } = await mockPublic(page, singleElimination(4, [[['1000001', '1000002']]]), {
    ...SETTINGS,
    finished: true
  });
  view.viewer = { role: null, me: keys['1000003'] ?? null, via: 'claim', signedIn: false };
  await page.goto(`/t/${CODE}`);
  const strip = page.getByRole('region', { name: 'Your match' });
  await expect(strip.locator('.tm-you-big')).toHaveText('Finish—');
  await expect(strip).not.toContainText(/Place|0-0-0/);
});

test('a player who has just lost their match is offered no drop request, while one still in is', async ({ page }) => {
  const semifinals = singleElimination(4, FOUR_PLAYER_ROUNDS.slice(0, 1));
  semifinals.pods[0]!.rounds[0]!.matches[1]!.outcome = 'pending';
  const { keys, view } = await mockPublic(page, semifinals, { ...SETTINGS, playerReporting: true });
  const as = async (id: string) => {
    view.viewer = { role: null, me: keys[id] ?? null, via: 'claim', claim: { popId: id }, signedIn: true };
    await page.goto(`/t/${CODE}`);
    await expect(page.getByRole('region', { name: 'Your match' })).toBeVisible();
  };
  await as('1000001');
  await expect(page.getByRole('button', { name: 'Request drop' })).toBeVisible();
  await as('1000004');
  await expect(page.getByRole('region', { name: 'Your match' })).toContainText('Fake 1000001');
  await expect(page.getByRole('button', { name: 'Request drop' })).toHaveCount(0);
});

test('a knocked-out player who also dropped carries the one flag, Dropped', async ({ page }) => {
  const t = finalPlaying();
  t.players.find(p => p.id === '1000003')!.droppedAfter = 1;
  await mockConsole(page, t);
  await page.goto(`/host/${CODE}`);
  await page.getByRole('tab', { name: 'Players', exact: true }).click();
  await expect(page.getByRole('row', { name: /1000003, Fake/ }).locator('.tm-flag')).toHaveText(['Dropped']);
});

test('with the match for third still playing beside a decided final, the console offers no End event in its head', async ({
  page
}) => {
  const t = singleElimination(4, FOUR_PLAYER_ROUNDS);
  t.pods[0]!.playoff3rd4th = true;
  t.pods[0]!.rounds[1]!.matches.push({ table: 2, p1: '1000004', p2: '1000002', outcome: 'pending', timestamp: '' });
  await mockConsole(page, t, { mode: 'tom' });
  await page.goto(`/host/${CODE}`);
  await expect(page.locator('.tm-tom-status').getByRole('button', { name: 'Link .tdf file' })).toBeVisible();
  await expect(page.locator('.tm-tom-status').getByRole('button', { name: 'End event' })).toHaveCount(0);
});

test('the lookup says who is out in one sentence a translation can shape', async ({ page }) => {
  const { keys, view } = await mockPublic(page, finalPlaying());
  await page.route(`**/api/tournaments/${CODE}/report`, route =>
    route.fulfill({ json: { candidates: [{ key: keys['1000003'], firstName: 'Fake', lastName: '1000003' }], view } })
  );
  await page.goto(`/t/${CODE}?lang=de`);
  await page.getByLabel('Nachname', { exact: true }).fill('1000003');
  await page.getByRole('button', { name: 'Mein Match finden' }).click();
  await expect(page.locator('.tm-identify')).toContainText('Ausgeschieden: Halbfinale');
});
