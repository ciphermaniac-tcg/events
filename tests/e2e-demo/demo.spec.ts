/**
 * The demo at demo.events.ciphermaniac.com: the site with its server in the
 * browser. It opens signed in on a sample event with sixteen players and their
 * lists, runs the console for real, keeps what you do across a reload, starts
 * over on Reset, and sends nothing anywhere.
 */

import { readFileSync } from 'node:fs';
import { expect, type Page, test } from '@playwright/test';

/** Every request that left the page for another origin; the public card data is answered empty. */
async function watched(page: Page): Promise<string[]> {
  const out: string[] = [];
  await page.route(
    url => url.hostname !== '127.0.0.1',
    route => {
      const url = new URL(route.request().url());
      if (url.hostname === 'r2.ciphermaniac.com' || url.hostname === 'r2.limitlesstcg.net') {
        return route.fulfill({ status: 404, body: '' });
      }
      out.push(url.href);
      return route.abort('blockedbyclient');
    }
  );
  return out;
}

async function openConsole(page: Page) {
  await page.goto('/');
  await page.getByRole('link', { name: 'Demo Games League Challenge', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Demo Games League Challenge');
}

test('opens signed in on the sample event, and pairs a round for real @mobile', async ({ page }) => {
  const out = await watched(page);
  await page.goto('/');
  await expect(page.getByRole('region', { name: 'Demo' })).toContainText('This is a demo.');
  await expect(page.getByRole('cell', { name: 'Demo Games League Challenge', exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Demo Games League Challenge', exact: true }).click();
  await page.getByRole('button', { name: 'Pair round 1' }).click();
  await expect(page.getByText('Round 1 of 5 in progress')).toBeVisible();
  await expect(page.locator('tbody tr')).toHaveCount(8);
  expect(out).toEqual([]);
});

test('draws under the security policy it is deployed with, which the preview server does not send', async ({
  page
}) => {
  await watched(page);
  const policy = /Content-Security-Policy: (.+)/.exec(readFileSync('dist-demo/_headers', 'utf8'))?.[1] ?? '';
  expect(policy).toContain('script-src');
  await page.route('/', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': policy } });
  });
  await openConsole(page);
});

test('every player handed in a real list, named by its archetype', async ({ page }) => {
  await watched(page);
  await openConsole(page);
  await page.getByRole('tab', { name: 'Decklists' }).click();
  await expect(page.getByText('16 lists')).toBeVisible();
  await expect(page.getByText('Archaludon Zoroark').first()).toBeVisible();
  await expect(page.getByText(/unclassified/i)).toHaveCount(0);
  // Each player is already on their list's deck, with nothing for staff to copy over.
  await expect(page.getByRole('button', { name: 'Use their deck' })).toHaveCount(0);
});

test('what you do stays across a reload, and Reset starts over', async ({ page }) => {
  await watched(page);
  await openConsole(page);
  await page.getByRole('button', { name: 'Pair round 1' }).click();
  await expect(page.getByText('Round 1 of 5 in progress')).toBeVisible();
  await page.reload();
  await expect(page.getByText('Round 1 of 5 in progress')).toBeVisible();

  const bar = page.getByRole('region', { name: 'Demo' });
  await bar.getByRole('button', { name: 'Reset demo' }).click();
  await expect(bar).toContainText('Start the demo over?');
  await bar.getByRole('button', { name: 'Reset', exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
  await page.getByRole('link', { name: 'Demo Games League Challenge', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Pair round 1' })).toBeVisible();
});

test('the big screen in another tab follows what the console does', async ({ context, page }) => {
  await watched(page);
  await openConsole(page);
  const screen = await context.newPage();
  await watched(screen);
  const code = new URL(page.url()).pathname.split('/')[2] ?? '';
  await screen.goto(`/t/${code}?screen=1`);
  await expect(screen.locator('.tm-screen-table')).toHaveCount(0);
  await page.getByRole('button', { name: 'Pair round 1' }).click();
  await expect(page.getByText('Round 1 of 5 in progress')).toBeVisible();
  await expect(screen.locator('.tm-screen-table').first()).toBeVisible({ timeout: 10_000 });

  // Reset in the console's tab starts the screen over too.
  const bar = page.getByRole('region', { name: 'Demo' });
  await bar.getByRole('button', { name: 'Reset demo' }).click();
  await bar.getByRole('button', { name: 'Reset', exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(screen.locator('.tm-screen-table')).toHaveCount(0, { timeout: 10_000 });
});

test('signing out and deleting the account are not part of the demo', async ({ page }) => {
  await watched(page);
  await page.goto('/');
  await expect(page.getByRole('cell', { name: 'Demo Games League Challenge', exact: true })).toBeVisible();
  const answers = await page.evaluate(async () => {
    const out = await fetch('/api/auth/logout', { method: 'POST' });
    const gone = await fetch('/api/me', { method: 'DELETE', body: JSON.stringify({ confirm: 'demo' }) });
    const me = (await (await fetch('/api/me')).json()) as { user?: { handle?: string } };
    return [out.status, gone.status, me.user?.handle];
  });
  expect(answers).toEqual([403, 403, 'demo']);

  await page.goto('/settings');
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByText('This isn’t part of the demo.')).toBeVisible();
});

test('a request for anywhere else is refused before it leaves', async ({ page }) => {
  const out = await watched(page);
  await page.goto('/');
  await expect(page.getByRole('cell', { name: 'Demo Games League Challenge', exact: true })).toBeVisible();
  const refused = await page.evaluate(() =>
    fetch('https://events.ciphermaniac.com/api/me').then(
      () => 'sent',
      (error: unknown) => String(error)
    )
  );
  expect(refused).toContain('The demo sends nothing');
  expect(out).toEqual([]);
});

test('a demo saved under another database schema starts over', async ({ page }) => {
  await watched(page);
  await openConsole(page);
  await page.getByRole('button', { name: 'Pair round 1' }).click();
  await expect(page.getByText('Round 1 of 5 in progress')).toBeVisible();
  await page.goto('/logo.svg');
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const opening = indexedDB.open('ciphermaniac-demo');
        opening.onerror = () => reject(new Error('IndexedDB would not open'));
        opening.onsuccess = () => {
          const saving = opening.result.transaction('database', 'readwrite');
          // As an older demo left it: a database without today's tables, and no word of its schema.
          saving.objectStore('database').put(new Uint8Array(), 'tournaments');
          saving.objectStore('database').delete('schema');
          saving.oncomplete = () => {
            opening.result.close();
            resolve();
          };
        };
      })
  );
  await openConsole(page);
  await expect(page.getByRole('button', { name: 'Pair round 1' })).toBeVisible();
});
