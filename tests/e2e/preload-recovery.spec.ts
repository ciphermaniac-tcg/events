import { readFileSync } from 'node:fs';
import { expect, type Page, type Route } from '@playwright/test';
import { test } from './network-guard';
import { deferred, never } from '../__utils__/deferred';
import { chunkOf } from './build-manifest';
import { manageOf, organizerMe, runCommands } from './console-fixture';
import { emptyTournament } from '../../shared/tournament/create';

const BUILT_PAGE = new URL('../../.cache/e2e-dist/index.html', import.meta.url);
const homeChunk = () => chunkOf('src/pages/tournaments/HostIndex.tsx');

async function mockHome(page: Page) {
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/me') {
      return route.fulfill({
        json: {
          user: { id: 'admin', name: 'Reese', handle: 'reese', role: 'admin', avatar: null, stores: [] },
          providers: ['google']
        }
      });
    }
    const answers: Record<string, unknown> = {
      '/api/tournaments': { tournaments: [] },
      '/api/history': { entries: [] },
      '/api/admin/applications': { applications: [] }
    };
    return route.fulfill({ status: path in answers ? 200 : 500, json: answers[path] ?? { error: path } });
  });
  await page.addInitScript(() => {
    new MutationObserver(() => {
      const error = document.querySelector('main .error-state');
      if (error) {
        sessionStorage.setItem('test:preload-error', error.textContent ?? '');
      }
    }).observe(document, { subtree: true, childList: true });
  });
}

test('a stale home chunk stays loading throughout its recovery reload @mobile', async ({ page }) => {
  await mockHome(page);
  const reload = deferred<void>();
  let documents = 0;
  page.on('request', request => {
    if (request.isNavigationRequest()) {
      documents += 1;
    }
  });
  let chunks = 0;
  await page.route(`**/${homeChunk()}`, async route => {
    chunks += 1;
    // Pages answers an obsolete asset with the HTML shell and a 200 status: once as the page asks,
    // and again as recovery fetches it afresh ahead of the reload.
    if (chunks <= 2) {
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Stale asset</title>' });
    }
    await reload.promise;
    return route.continue();
  });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect.poll(() => chunks).toBe(3);
  await expect
    .poll(() =>
      page.evaluate(() => ({
        loading: Boolean(document.querySelector('main .skeleton')),
        error: document.querySelector('main .error-state')?.textContent ?? null
      }))
    )
    .toEqual({ loading: true, error: null });
  expect(await page.evaluate(() => sessionStorage.getItem('test:preload-error'))).toBeNull();
  reload.resolve();
  await expect(page.getByRole('tabpanel', { name: 'Organizing' })).toBeVisible();
  expect(documents).toBe(2);
  expect(chunks).toBe(3);
  expect(await page.evaluate(() => sessionStorage.getItem('test:preload-error'))).toBeNull();
});

test('a chunk that still fails after recovery shows its real error without a reload loop', async ({ page }) => {
  await mockHome(page);
  let documents = 0;
  page.on('request', request => {
    if (request.isNavigationRequest()) {
      documents += 1;
    }
  });
  await page.route(`**/${homeChunk()}`, route =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Missing asset</title>' })
  );
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Something went wrong' })).toBeVisible();
  // Already home: a Go home link would lead back to the same error.
  await expect(page.getByRole('link', { name: 'Go home' })).toHaveCount(0);
  expect(documents).toBe(2);
});

test('a page whose code fails with the site out of reach shows its error rather than reloading, and comes back by itself', async ({
  page
}) => {
  await mockHome(page);
  let offline = false;
  let documents = 0;
  page.on('request', request => {
    if (request.isNavigationRequest()) {
      documents += 1;
    }
  });
  await page.route(`**/${chunkOf('src/pages/tournaments/HistoryPage.tsx')}`, route =>
    offline ? route.abort('internetdisconnected') : route.continue()
  );
  await page.route(
    url => url.pathname === '/',
    route => (offline ? route.abort('internetdisconnected') : route.continue())
  );
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('tabpanel', { name: 'Organizing' })).toBeVisible();
  offline = true;
  await page.evaluate(() => {
    history.pushState(null, '', '/history');
    dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(page.getByRole('heading', { name: 'Something went wrong' })).toBeVisible();
  expect(documents).toBe(1);
  offline = false;
  await expect(page.getByRole('heading', { name: 'History', level: 1 })).toBeVisible({ timeout: 15_000 });
});

const lostFiles = {
  'entry script': () => chunkOf('index.html'),
  'shared code': () => /href="\/(assets\/\w+\.js)"/.exec(readFileSync(BUILT_PAGE, 'utf8'))![1],
  'own code': homeChunk,
  stylesheet: () => /"(assets\/\w+\.css)"/.exec(readFileSync(BUILT_PAGE, 'utf8'))![1]
};
for (const [name, file] of Object.entries(lostFiles)) {
  test(`a page whose ${name} never arrived comes back by itself once the site answers`, async ({ page }) => {
    await mockHome(page);
    let offline = true;
    const drop = (route: Route) => (offline ? route.abort('connectionreset') : route.continue());
    await page.route(`**/${file()}`, drop);
    await page.route(
      url => url.pathname === '/',
      route => (route.request().method() === 'HEAD' ? drop(route) : route.continue())
    );
    await page.goto('/', { waitUntil: 'commit' });
    await page.waitForEvent('requestfailed', request => request.url().endsWith(file()));
    await page.waitForTimeout(500);
    offline = false;
    await expect(page.getByRole('tabpanel', { name: 'Organizing' })).toBeVisible({ timeout: 15_000 });
    // Only the full stylesheet hides this one.
    await expect(page.locator('.skip-link')).toHaveCSS('position', 'absolute', { timeout: 15_000 });
  });
}

test('a stylesheet lost for longer than the app waits for it still comes back, without a reload', async ({ page }) => {
  await mockHome(page);
  let offline = true;
  const seen = await countDocuments(page);
  await page.route(`**/${lostFiles.stylesheet()}`, route =>
    offline ? route.abort('connectionreset') : route.continue()
  );
  await page.goto('/', { waitUntil: 'commit' });
  const skip = page.locator('.skip-link');
  await expect(skip).toHaveCSS('position', 'static', { timeout: 10_000 });
  await page.waitForTimeout(1_000);
  offline = false;
  await expect(skip).toHaveCSS('position', 'absolute', { timeout: 15_000 });
  expect(seen.documents).toBe(1);
});

/** What a server can answer for a file for good: the page itself, as Pages once did, a missing file, or an outage. */
const BROKEN = {
  'the page': { status: 200, contentType: 'text/html', body: '<!doctype html><title>Not a script</title>' },
  'a 404': { status: 404, contentType: 'text/html', body: 'Not found' },
  'a 503': { status: 503, contentType: 'text/plain', body: 'Down' }
};

async function countDocuments(page: Page) {
  const seen = { documents: 0, files: 0, questions: 0 };
  page.on('request', request => {
    seen.documents += Number(request.isNavigationRequest());
    seen.questions += Number(request.method() === 'HEAD');
  });
  return seen;
}

/** Lets minutes pass on the page's clock, with a beat after each step for what they started. */
async function pass(page: Page, minutes: number) {
  for (let step = 0; step < minutes * 6; step += 1) {
    await page.clock.fastForward(10_000);
    await page.waitForTimeout(60);
  }
}

for (const [answer, response] of Object.entries(BROKEN)) {
  for (const kind of ['entry script', 'stylesheet'] as const) {
    test(`with ${answer} for its ${kind} for good, the page reloads once at most and stops`, async ({ page }) => {
      await page.clock.install();
      await mockHome(page);
      const seen = await countDocuments(page);
      await page.route(`**/${lostFiles[kind]()}`, route => {
        seen.files += 1;
        return route.fulfill(response);
      });
      await page.goto('/', { waitUntil: 'commit' });
      await pass(page, 4);
      expect(seen.documents).toBeLessThanOrEqual(2);
      if (response.status < 500) {
        // Each page asks as it loads and as the app gives up waiting for it, and once more after each to be sure.
        expect(seen.files).toBeLessThanOrEqual(8);
      }
    });
  }
}

test('a first page whose code stalls keeps asking for the site, and stops once it is in', async ({ page }) => {
  await page.clock.install();
  await mockHome(page);
  const seen = await countDocuments(page);
  const held = deferred<void>();
  await page.route(`**/${homeChunk()}`, async route => {
    await held.promise;
    await route.continue();
  });
  await page.goto('/', { waitUntil: 'commit' });
  await pass(page, 0.5);
  expect(seen.questions).toBeGreaterThan(1);
  held.resolve();
  await expect(page.getByRole('tabpanel', { name: 'Organizing' })).toBeVisible();
  const asked = seen.questions;
  await pass(page, 1);
  expect(seen.questions).toBe(asked);
});

test('a row the head shows unasked never reloads the page when its code is lost', async ({ page }) => {
  await mockHome(page);
  const seen = await countDocuments(page);
  let missing = 0;
  await page.route(`**/${chunkOf('src/components/CurrentEvent.tsx')}`, route => {
    missing += 1;
    return route.fulfill(BROKEN['a 404']);
  });
  await page.goto('/');
  await expect(page.getByRole('tabpanel', { name: 'Organizing' })).toBeVisible();
  await expect.poll(() => missing).toBeGreaterThan(0);
  await page.waitForTimeout(1_000);
  expect(seen.documents).toBe(1);
  // What someone opens still brings one.
  await page.route(`**/${chunkOf('src/pages/tournaments/HistoryPage.tsx')}`, route => route.fulfill(BROKEN['a 404']));
  await page.evaluate(() => {
    history.pushState(null, '', '/history');
    dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect.poll(() => seen.documents).toBe(2);
});

test('text typed in the console survives a missing stylesheet of a panel nobody opened', async ({ page }) => {
  const player = { firstName: 'Player1', lastName: 'Test' };
  const manage = manageOf('TYPED', runCommands(emptyTournament({ name: 'Typed' }), { type: 'addPlayer', player }));
  await page.route('**/api/**', route => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname === '/api/me') {
      return route.fulfill({ json: organizerMe() });
    }
    return searchParams.has('since') ? route.fulfill({ status: 204 }) : route.fulfill({ json: manage });
  });
  // The page names what it opens on, so any other stylesheet is one fetched ahead of need.
  const named = readFileSync(BUILT_PAGE, 'utf8');
  let missing = 0;
  await page.route(
    url => url.pathname.endsWith('.css') && !named.includes(url.pathname.slice(1)),
    route => {
      missing += 1;
      return route.fulfill(BROKEN['a 404']);
    }
  );
  const seen = await countDocuments(page);
  await page.goto('/host/TYPED?tab=players');
  const search = page.getByRole('searchbox', { name: 'Search players' });
  await search.pressSequentially('Player1 with a long name', { delay: 200 });
  await expect(search).toHaveValue('Player1 with a long name');
  expect(missing).toBeGreaterThan(0);
  expect(seen.documents).toBe(1);
});

test('another module of the site’s that fails after the app has drawn does not reload it over and over', async ({
  page
}) => {
  await mockHome(page);
  const seen = await countDocuments(page);
  await page.route('**/assets/missing.js', route => route.fulfill(BROKEN['a 404']));
  await page.addInitScript(() => {
    new MutationObserver((_, watch) => {
      if (document.querySelector('.skip-link')) {
        watch.disconnect();
        const script = Object.assign(document.createElement('script'), { type: 'module', src: '/assets/missing.js' });
        document.head.append(script);
      }
    }).observe(document, { subtree: true, childList: true });
  });
  await page.goto('/', { waitUntil: 'commit' });
  await page.waitForTimeout(3_000);
  await expect(page.getByRole('tabpanel', { name: 'Organizing' })).toBeVisible();
  expect(seen.documents).toBeLessThanOrEqual(2);
});

test('Try again brings back a page that lost its file to a second drop soon after the first', async ({ page }) => {
  await mockHome(page);
  let offline = false;
  const drop = (route: Route) => (offline ? route.abort('internetdisconnected') : route.continue());
  const lost = [chunkOf('src/pages/tournaments/HistoryPage.tsx'), chunkOf('src/pages/tournaments/PrivacyPage.tsx')];
  await page.route(url => url.pathname === '/' || lost.some(file => url.pathname.endsWith(file)), drop);
  await page.goto('/');
  for (const [path, title] of [
    ['/history', 'History'],
    ['/privacy', 'Privacy Policy']
  ]) {
    await expect(page.locator('main h1, main [role=tabpanel]').first()).toBeVisible();
    offline = true;
    await page.evaluate(to => {
      history.pushState(null, '', to);
      dispatchEvent(new PopStateEvent('popstate'));
    }, path);
    await expect(page.getByRole('heading', { name: 'Something went wrong' })).toBeVisible();
    offline = false;
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('heading', { name: title, level: 1 })).toBeVisible();
  }
});

/** Opens a console whose Players panel a drop has lost, soon after a reload, and answers its Try again once the signal is back. */
async function lostPanel(page: Page) {
  const manage = manageOf('PANEL', emptyTournament({ name: 'Panel' }));
  await page.route('**/api/**', route => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname === '/api/me') {
      return route.fulfill({ json: organizerMe() });
    }
    return searchParams.has('since') ? route.fulfill({ status: 204 }) : route.fulfill({ json: manage });
  });
  let offline = true;
  const panel = chunkOf('src/pages/tournaments/PlayersPanel.tsx');
  await page.route(
    url => url.pathname === '/' || url.pathname.endsWith(panel),
    route => (offline ? route.abort('internetdisconnected') : route.continue())
  );
  await page.goto('/host/PANEL?tab=players');
  const again = page.getByRole('button', { name: 'Try again' });
  await expect(again).toBeVisible();
  await page.evaluate(() => {
    const build = document.querySelector<HTMLScriptElement>('script[type=module][src^="/"]')!.src;
    sessionStorage.setItem('cm-file', JSON.stringify([build, Date.now()]));
  });
  offline = false;
  return again;
}

test('Try again brings back a console panel lost to a second drop soon after the first', async ({ page }) => {
  await (await lostPanel(page)).click();
  await expect(page.getByRole('button', { name: 'Add player' }).first()).toBeVisible();
});

test('Try again brings back a console panel while another is still being fetched ahead', async ({ page }) => {
  const ahead = `**/${chunkOf('src/pages/tournaments/StaffSheet.tsx')}`;
  const asked = page.waitForRequest(ahead);
  await page.route(ahead, () => never());
  const again = await lostPanel(page);
  await asked;
  await again.click();
  await expect(page.getByRole('button', { name: 'Add player' }).first()).toBeVisible();
});

test('the error screen clears when the visitor leaves it, by its link or the head bar', async ({ page }) => {
  await mockHome(page);
  await page.route(`**/${chunkOf('src/pages/tournaments/HistoryPage.tsx')}`, route =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Missing asset</title>' })
  );
  const error = page.getByRole('heading', { name: 'Something went wrong' });
  const home = page.getByRole('tabpanel', { name: 'Organizing' });
  await page.goto('/history', { waitUntil: 'domcontentloaded' });
  await expect(error).toBeVisible();
  await expect(page).toHaveTitle(/^Something went wrong/);
  await page.getByRole('link', { name: 'Go home' }).click();
  await expect(home).toBeVisible();
  await expect(error).toBeHidden();
  await expect(page).not.toHaveTitle(/^Something went wrong/);
  // Back to the broken page, then out again by the site's name in the head bar.
  await page.goBack();
  await expect(error).toBeVisible();
  await page.locator('.site-head-name').click();
  await expect(home).toBeVisible();
  await expect(error).toBeHidden();
});
