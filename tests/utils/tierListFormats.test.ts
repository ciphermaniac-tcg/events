import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchFormatArchetypes, loadTierFormats, tierFormats } from '../../src/lib/data/formats';
import snapshot from '../fixtures/e2e/assets/format-archetypes.json';

test('frozen past formats remain available when the metadata request is offline', async () => {
  await assert.rejects(
    loadTierFormats(async () => {
      throw new Error('offline');
    })
  );
  assert.deepEqual(
    tierFormats().map(format => format.id),
    ['standard', 'ex', '2010', '2011', '2016', 'sumlot', 'rmep']
  );
});

test('published formats populate the catalog and preserve the report interface', async () => {
  await loadTierFormats(async () => snapshot);
  assert.deepEqual(
    tierFormats().map(format => format.id),
    ['standard', 'expanded', 'ex', '2016']
  );
  assert.deepEqual(await fetchFormatArchetypes('ex'), [
    { label: 'Synthetic Vintage Deck', percent: 25, icons: ['pikachu'] }
  ]);
  assert.deepEqual(await fetchFormatArchetypes('2016'), [{ label: 'Synthetic Deck', percent: 25, icons: ['pikachu'] }]);
});

test('malformed or failed refreshes preserve the last usable snapshot', async () => {
  await loadTierFormats(async () => snapshot);
  const invalid = [
    null,
    {},
    { formats: [null] },
    { formats: [{ ...snapshot.formats[0], id: 'standard' }] },
    { formats: [{ ...snapshot.formats[0], group: 'invalid' }] },
    { formats: [snapshot.formats[0], snapshot.formats[0]] }
  ];
  for (const value of invalid) {
    await assert.rejects(loadTierFormats(async () => value));
  }
  for (const change of [
    { name: '' },
    { name: 'Other' },
    { share: 101 },
    { share: 0 },
    { icons: ['../bad'] },
    { icons: [] }
  ]) {
    const value = structuredClone(snapshot);
    Object.assign(value.formats[0]!.archetypes[0]!, change);
    await assert.rejects(loadTierFormats(async () => value));
  }
  await assert.rejects(
    loadTierFormats(async () => {
      throw new Error('offline');
    })
  );
  assert.equal(tierFormats().length, snapshot.formats.length + 1);
});

test('formats and archetype names must be unique', async () => {
  const value = structuredClone(snapshot);
  value.formats[0]!.archetypes = [
    ...value.formats[0]!.archetypes,
    { name: 'Synthetic Expanded Deck', share: 50, icons: ['pikachu'] }
  ];
  await assert.rejects(loadTierFormats(async () => value));
});
