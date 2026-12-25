import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sentryOptions } from '../../functions/lib/sentry.ts';

test('Sentry stays off without a DSN, and traces nothing', () => {
  assert.equal(sentryOptions({}).dsn, undefined);
  assert.ok(!('tracesSampleRate' in sentryOptions({ ENVIRONMENT: 'production' })));
});

test('Sentry collects nothing about the visitor', () => {
  const { dataCollection } = sentryOptions({ ENVIRONMENT: 'production' });
  for (const key of [
    'userInfo',
    'cookies',
    'httpHeaders',
    'urlQueryParams',
    'databaseQueryData',
    'stackFrameVariables'
  ] as const) {
    assert.equal(dataCollection[key], false, key);
  }
  assert.deepEqual(dataCollection.httpBodies, []);
  const { maxBreadcrumbs, tracePropagationTargets } = sentryOptions({});
  assert.equal(maxBreadcrumbs, 0);
  assert.deepEqual(tracePropagationTargets, []);
});
