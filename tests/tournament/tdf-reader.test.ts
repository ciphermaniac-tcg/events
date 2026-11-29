/** The home page's TOM file reader is the shared one, loaded on its own. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseTdf as shared } from '../../shared/tournament/tdf';
import { parseTdf } from '../../src/pages/tournaments/tdfReader';

test('the reader the home page loads on a pick reads a TOM file as the shared reader does', () => {
  const source = readFileSync(new URL('../fixtures/tdf/challenge-midevent.tdf', import.meta.url), 'utf8');
  assert.deepEqual(parseTdf(source), shared(source));
  assert.equal(parseTdf(source).info.name, 'Fixture Challenge & Friends');
});

test('the reader takes back only the player IDs a download wrote, not an organizer’s', () => {
  const source = readFileSync(new URL('../fixtures/tdf/challenge-midevent.tdf', import.meta.url), 'utf8').replace(
    / popid="[^"]*"/,
    ' popid="1000000123"'
  );
  assert.equal(parseTdf(source).info.organizerPopId, '1000000123');
});
