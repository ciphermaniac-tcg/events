/**
 * The browser tests' `test`: a page may reach the preview and fixture servers
 * and nothing else. A request anywhere else is refused and fails the test
 * that made it, so no test passes only because the real network answered.
 * @module tests/e2e/network-guard
 */

import { readFileSync } from 'node:fs';
import { test as base, expect } from '@playwright/test';

/**
 * Any http(s) URL whose host is not 127.0.0.1 or localhost. A pattern, unlike a
 * predicate, is matched in the browser, so requests to the local servers are
 * not paused and sent to the test worker to be let through.
 */
const LEAVES_LOCAL_SERVERS = /^(?!https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/)/;

/** Where a sprite missing from the fixtures falls back to (components/ArchetypeIcon.tsx), drawn here with a local image. */
const SPRITE_FALLBACK_HOST = 'r2.limitlesstcg.net';
const SPRITE = readFileSync(new URL('../../static/img/substitute.png', import.meta.url));

export const test = base.extend<{ externalRequests: string[] }>({
  externalRequests: [
    async ({ context }, use) => {
      const refused: string[] = [];
      await context.route(LEAVES_LOCAL_SERVERS, route => {
        const url = new URL(route.request().url());
        if (url.hostname === SPRITE_FALLBACK_HOST) {
          return route.fulfill({ contentType: 'image/png', body: SPRITE });
        }
        refused.push(url.href);
        return route.abort('blockedbyclient');
      });
      await use(refused);
      expect(refused, 'requests that left the preview and fixture servers').toEqual([]);
    },
    { auto: true }
  ]
});
