import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

type Handler = (event: { error?: unknown; reason?: unknown }) => void;

const handlers = new Map<string, Handler>();
const sent: string[] = [];
const page = 'https://events.ciphermaniac.com';

/** An error as the browser throws it from the site's own script, or from another origin's. */
function thrown(message: string, from = `${page}/assets/abc123.js`): Error {
  const error = new Error(message);
  error.stack = `Error: ${message}\n    at run (${from}:1:200)`;
  return error;
}

Object.assign(globalThis, {
  window: globalThis,
  SENTRY_DSN: 'https://key@o1.ingest.sentry.io/1',
  location: new URL(`${page}/t/ABC123?player=Jane%20Doe`),
  addEventListener: (type: string, handler: Handler) => handlers.set(type, handler),
  fetch: async (_url: string, init: { body: string }) => {
    sent.push(String(init.body));
    return new Response('{}');
  }
});
console.error = () => {};
await import('../../src/lib/errorReport.ts');

/** Lets the client load, build the envelope and hand it to fetch. */
const settle = () => sleep(200);

test('an uncaught error reaches Sentry without the visitor or the query', async t => {
  handlers.get('error')?.({ error: thrown('Round failed to pair') });
  await t.waitFor(() => assert.equal(sent.length, 1), { timeout: 10_000 });
  assert.match(sent[0], /Round failed to pair/);
  assert.match(sent[0], /"release":"web"/);
  assert.doesNotMatch(sent[0], /Jane|player=|ip_address/);
});

test('noise and errors from other origins stay out', async () => {
  handlers.get('unhandledrejection')?.({ reason: thrown('Failed to fetch') });
  handlers.get('error')?.({ error: thrown('Extension broke', 'chrome-extension://abc/content.js') });
  handlers.get('error')?.({ error: null });
  await settle();
  assert.equal(sent.length, 1);
});
