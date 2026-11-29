import assert from 'node:assert/strict';
import test from 'node:test';

import { BULK_QUESTIONS } from './conformance-bulk-questions.ts';
import { REGRESSIONS } from './conformance-bulk-regression-list.ts';
import { loadRegression } from './conformance-fixtures.ts';
import { replayScenario } from './conformance-replayer.ts';

for (const [id, { sha256, covers }] of Object.entries(REGRESSIONS)) {
  test(`TOM bulk regression ${id}: ${covers}`, () => {
    assert.deepEqual(replayScenario(loadRegression(id, sha256), { questions: BULK_QUESTIONS }), []);
  });
}
