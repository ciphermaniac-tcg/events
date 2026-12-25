/**
 * Characterization tests for the browser data transport.
 *
 * These pin the transport's behavior — dedupe, eviction on failure, 404
 * handling, release-path resolution, and missing-release-body recovery — so the decomposition of that
 * module cannot change it by accident. Written against the injected seams, not
 * against the app's globals.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createDataClient, type DataClientOptions } from '../../src/lib/data/client.ts';
import { R2_ORIGIN as R2_BASE } from '../../src/lib/constants.ts';

interface StubCall {
  url: string;
  init?: RequestInit;
}

/** A fetch stub that records calls and answers from a path → response table. */
function makeFetch(table: Record<string, () => Response | Promise<Response>>, fallback?: () => Response) {
  const calls: StubCall[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    for (const [needle, respond] of Object.entries(table)) {
      if (url.includes(needle)) {
        return respond();
      }
    }
    return fallback ? fallback() : new Response('not found', { status: 404 });
  }) as typeof globalThis.fetch;
  return { impl, calls };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** A client with every seam stubbed to an inert default. */
function client(options: DataClientOptions = {}) {
  return createDataClient({
    resolvePath: p => p,
    recoverFromMissingBody: () => false,
    ...options
  });
}

// ---------------------------------------------------------------------------
// Success and URL construction
// ---------------------------------------------------------------------------

test('a successful fetch returns the parsed body from the R2 origin', async () => {
  const { impl, calls } = makeFetch({ '/reports/x.json': () => json({ ok: 1 }) });
  const c = client({ fetch: impl });
  assert.deepEqual(await c.fetchJson('/reports/x.json'), { ok: 1 });
  assert.equal(calls[0].url, `${R2_BASE}/reports/x.json`);
  assert.equal((calls[0].init as RequestInit).mode, 'cors', 'CORS mode is required for cross-origin R2 reads');
});

// ---------------------------------------------------------------------------
// Error responses
// ---------------------------------------------------------------------------

test('a required fetch rejects on 404 with the URL and status in the message', async () => {
  const { impl } = makeFetch({}, () => new Response('gone', { status: 404, statusText: 'Not Found' }));
  await assert.rejects(client({ fetch: impl }).fetchJson('/reports/missing.json'), /missing\.json: 404/);
});

test('a transport failure propagates', async () => {
  const impl = (async () => {
    throw new TypeError('network down');
  }) as typeof globalThis.fetch;
  await assert.rejects(client({ fetch: impl }).fetchJson('/reports/x.json'), /network down/);
});

// ---------------------------------------------------------------------------
// Dedupe
// ---------------------------------------------------------------------------

test('concurrent requests for one URL share a single fetch', async () => {
  let resolveBody: (v: Response) => void = () => {};
  const gate = new Promise<Response>(resolve => {
    resolveBody = resolve;
  });
  const { impl, calls } = makeFetch({ '/reports/x.json': () => gate });
  const c = client({ fetch: impl });

  const all = Promise.all([
    c.fetchJson('/reports/x.json'),
    c.fetchJson('/reports/x.json'),
    c.fetchJson('/reports/x.json')
  ]);
  resolveBody(json({ ok: 1 }));
  const results = await all;

  assert.equal(calls.length, 1, 'three callers, one download');
  assert.deepEqual(results, [{ ok: 1 }, { ok: 1 }, { ok: 1 }]);
});

test('a resolved response is reused for the life of the page', async () => {
  const { impl, calls } = makeFetch({ '/reports/x.json': () => json({ ok: 1 }) });
  const c = client({ fetch: impl });
  await c.fetchJson('/reports/x.json');
  await c.fetchJson('/reports/x.json');
  assert.equal(calls.length, 1);
});

test('an error response is released rather than left unread', async () => {
  // An unread body holds its request open in the browser, so the page never
  // reaches network idle; Lighthouse then waits out its whole load timeout.
  const responses: Response[] = [];
  const answer = (status: number) => () => {
    const response = new Response('gone', { status });
    responses.push(response);
    return response;
  };
  const { impl } = makeFetch({ missing: answer(404), required: answer(500) });
  const c = client({ fetch: impl });
  await assert.rejects(c.fetchJson('/reports/missing.json'), /404/);
  await assert.rejects(c.fetchJson('/reports/required.json'), /500/);
  assert.deepEqual(
    responses.map(response => response.bodyUsed),
    [true, true]
  );
});

// ---------------------------------------------------------------------------
// Failure eviction — a retry must actually retry
// ---------------------------------------------------------------------------

test('a rejected request is evicted so a retry hits the network', async () => {
  let attempt = 0;
  const impl = (async () => {
    attempt += 1;
    return attempt === 1 ? new Response('boom', { status: 500 }) : json({ ok: 1 });
  }) as typeof globalThis.fetch;
  const c = client({ fetch: impl });

  await assert.rejects(c.fetchJson('/reports/x.json'));
  assert.deepEqual(await c.fetchJson('/reports/x.json'), { ok: 1 });
  assert.equal(attempt, 2);
});

// ---------------------------------------------------------------------------
// Release-path resolution
// ---------------------------------------------------------------------------

test('paths go through the release resolver before being fetched', async () => {
  const { impl, calls } = makeFetch({}, () => json({ ok: 1 }));
  const c = client({
    fetch: impl,
    resolvePath: p => (p === '/reports/Online - Last 14 Days/master.json' ? '/releases/v1/abc/online/master.json' : p)
  });
  await c.fetchJson('/reports/Online - Last 14 Days/master.json');
  assert.equal(calls[0].url, `${R2_BASE}/releases/v1/abc/online/master.json`);
});

test('the cache is keyed by the RESOLVED url, so two legacy paths sharing a release body share a fetch', async () => {
  const { impl, calls } = makeFetch({}, () => json({ ok: 1 }));
  const c = client({ fetch: impl, resolvePath: () => '/releases/v1/abc/shared.json' });
  await c.fetchJson('/reports/a.json');
  await c.fetchJson('/reports/b.json');
  assert.equal(calls.length, 1);
});

test('a resolver that answers later is awaited before anything is fetched', async () => {
  const { impl, calls } = makeFetch({}, () => json({ ok: 1 }));
  const c = client({ fetch: impl, resolvePath: async () => '/releases/v1/abc/x.json' });
  await Promise.all([c.fetchJson('/reports/x.json'), c.fetchJson('/reports/x.json')]);
  assert.deepEqual(
    calls.map(call => call.url),
    [`${R2_BASE}/releases/v1/abc/x.json`]
  );
});

// ---------------------------------------------------------------------------
// Missing immutable release body
// ---------------------------------------------------------------------------

test('a 404 on an immutable release body starts recovery and never resolves', async () => {
  const { impl } = makeFetch({}, () => new Response('gone', { status: 404 }));
  let recovered = 0;
  const c = client({
    fetch: impl,
    resolvePath: () => '/releases/v1/abc/master.json',
    recoverFromMissingBody: () => {
      recovered += 1;
      return true;
    }
  });

  const pending = c.fetchJson('/reports/master.json');
  const settled = await Promise.race([pending.then(() => 'settled'), Promise.resolve('pending')]);
  assert.equal(settled, 'pending', 'a navigation is underway; the caller must not see a value or an error');
  assert.equal(recovered, 1);
});

test('a release-body 404 that cannot recover falls back to normal 404 handling', async () => {
  const { impl } = makeFetch({}, () => new Response('gone', { status: 404, statusText: 'Not Found' }));
  const c = client({
    fetch: impl,
    resolvePath: () => '/releases/v1/abc/master.json',
    recoverFromMissingBody: () => false
  });
  await assert.rejects(c.fetchJson('/reports/master.json'), /404/);
});

test('a non-404 error on a release body is an error, not a recovery', async () => {
  const { impl } = makeFetch({}, () => new Response('boom', { status: 500, statusText: 'Server Error' }));
  let recovered = 0;
  const c = client({
    fetch: impl,
    recoverFromMissingBody: () => {
      recovered += 1;
      return true;
    }
  });
  await assert.rejects(c.fetchJson('/reports/x.json'), /500/);
  assert.equal(recovered, 0);
});

// ---------------------------------------------------------------------------
// Isolation
// ---------------------------------------------------------------------------

test('two clients do not share a cache', async () => {
  const { impl, calls } = makeFetch({}, () => json({ ok: 1 }));
  await client({ fetch: impl }).fetchJson('/reports/x.json');
  await client({ fetch: impl }).fetchJson('/reports/x.json');
  assert.equal(calls.length, 2);
});
