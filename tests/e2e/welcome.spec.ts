/**
 * The age check a new sign-up waits on, against a mocked function: an adult
 * goes on to where sign-in started with the username and name given, a minor
 * is told accounts are for adults with no form left to try again, and a wait
 * that ran out, or none at all, offers sign-in. Signed in, the page is a sign-in's
 * ask for the username, name or Player ID the account is missing, which Not now skips.
 */

import { expect, type Page } from '@playwright/test';
import { test } from './network-guard';

/** Answers the age check with `status` and `body`, and records what each ask sent; `waiting`: a sign-up waits. */
async function mockAgeCheck(page: Page, status: number, body: unknown, waiting = true): Promise<unknown[]> {
  const sent: unknown[] = [];
  await page.route('**/api/**', async route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === '/api/auth/age' && request.method() === 'POST') {
      sent.push(request.postDataJSON());
      await route.fulfill({ status, json: body });
    } else if (pathname === '/api/auth/age') {
      await route.fulfill(
        waiting ? { status: 204 } : { status: 410, json: { error: 'Please sign in again to continue.' } }
      );
    } else if (pathname === '/api/me') {
      await route.fulfill({ json: { user: null, providers: ['google'] } });
    } else {
      await route.fulfill({ status: 404, json: { error: 'Not mocked' } });
    }
  });
  return sent;
}

test('an adult’s birth date goes on to where sign-in started', async ({ page }) => {
  const sent = await mockAgeCheck(page, 200, { next: '/history' });
  await page.goto('/welcome');
  await expect(page.getByRole('heading', { level: 1, name: 'Set up your account' })).toBeVisible();
  const continueButton = page.getByRole('button', { name: 'Continue' });
  await expect(continueButton).toBeEnabled();
  await page.getByLabel('Username').fill('gato.club');
  await page.getByLabel('First name').fill('Thiago');
  await page.getByLabel('Birth date').fill('1990-06-15');
  await continueButton.click();
  await expect(page).toHaveURL(/\/history$/);
  expect(sent).toEqual([{ handle: 'gato.club', firstName: 'Thiago', lastName: '', birthDate: '1990-06-15' }]);
});

test('a minor is told accounts are for adults, with nothing left to try again', async ({ page }) => {
  await mockAgeCheck(page, 403, { error: 'Ciphermaniac accounts are for people 16 and older.', minor: true });
  await page.goto('/welcome');
  await page.getByLabel('Birth date').fill('2015-01-01');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('Ciphermaniac accounts are for people 16 and older.')).toBeVisible();
  await expect(page.getByLabel('Birth date')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Sign in' })).toHaveCount(0);
});

test('a wait that ran out offers sign-in again', async ({ page }) => {
  await mockAgeCheck(page, 410, { error: 'Please sign in again to continue.' });
  await page.goto('/welcome');
  await page.getByLabel('Birth date').fill('1990-06-15');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('Please sign in again to continue.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/settings');
});

test('without a sign-up waiting, the page asks for sign-in before any form', async ({ page }) => {
  await mockAgeCheck(page, 410, { error: 'Please sign in again to continue.' }, false);
  await page.goto('/welcome');
  await expect(page.getByText('Please sign in again to continue.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/settings');
  await expect(page.getByLabel('Birth date')).toHaveCount(0);
});

test('a sign-in’s ask for what the account is missing can be skipped, and goes on', async ({ page }) => {
  const sent: unknown[] = [];
  const user = { id: 'old', name: 'player-ab12cd34', handle: 'player-ab12cd34', firstName: null, lastName: null };
  await page.route('**/api/**', async route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === '/api/me/setup') {
      sent.push(request.postDataJSON());
      await route.fulfill({ json: { user } });
    } else if (pathname === '/api/me') {
      await route.fulfill({ json: { user, providers: ['google'] } });
    } else {
      await route.fulfill({ status: 404, json: { error: 'Not mocked' } });
    }
  });
  await page.goto('/welcome?next=%2Fhistory');
  await expect(page.getByLabel('Username')).toHaveValue('player-ab12cd34');
  await expect(page.getByLabel('Birth date')).toHaveCount(0);
  await expect(page.getByLabel('Player ID')).toBeVisible();
  const pages: string[] = [];
  page.on('request', request => request.isNavigationRequest() && pages.push(request.url()));
  await page.getByRole('button', { name: 'Not now' }).click();
  await expect(page).toHaveURL(/\/history$/);
  await expect(page.getByRole('heading', { level: 1, name: 'History' })).toBeVisible();
  // The page goes on where it is: a load of its own would start over on a weak signal.
  expect(pages).toEqual([]);
  expect(sent).toEqual([{}]);
});

test('an ask that would go on to itself goes home instead of waiting for good', async ({ page }) => {
  const user = { id: 'old', name: 'player-ab12cd34', handle: 'player-ab12cd34', firstName: null, lastName: null };
  await page.route('**/api/**', route =>
    route.fulfill(
      new URL(route.request().url()).pathname.startsWith('/api/me')
        ? { json: { user, providers: ['google'] } }
        : { status: 404, json: { error: 'Not mocked' } }
    )
  );
  await page.goto('/welcome?next=%2Fwelcome%3Fnext%3D%2Fhistory');
  await page.getByRole('button', { name: 'Not now' }).click();
  await expect(page).toHaveURL(/:\d+\/$/);
});

test('a new sign-up in a browser still signed in to another account gets the age check', async ({ page }) => {
  const user = { id: 'other', name: 'other', handle: 'other', firstName: null, lastName: null };
  await page.route('**/api/**', route =>
    route.fulfill(
      new URL(route.request().url()).pathname === '/api/me'
        ? { json: { user, providers: ['google'] } }
        : { status: 404, json: { error: 'Not mocked' } }
    )
  );
  await page.goto('/welcome');
  await expect(page.getByLabel('Birth date')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Not now' })).toHaveCount(0);
});
