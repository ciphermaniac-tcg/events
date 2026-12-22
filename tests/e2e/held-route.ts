import type { Page } from '@playwright/test';
import { deferred } from '../__utils__/deferred';

/** Holds every `method` request to `url` until `release`, then lets the routes already set answer; `asks` counts them. */
export async function holdRoute(page: Page, url: string, method: string) {
  const gate = deferred<void>();
  let asks = 0;
  await page.route(url, async route => {
    if (route.request().method() === method) {
      asks += 1;
      await gate.promise;
    }
    await route.fallback();
  });
  return { asks: () => asks, release: () => gate.resolve() };
}
