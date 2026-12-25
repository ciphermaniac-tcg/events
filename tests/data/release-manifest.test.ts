/** The main site's release manifest, as this site reads it (see shared/releaseManifest.ts). */

import test from 'node:test';
import assert from 'node:assert/strict';

import { readRelease } from '../../shared/releaseManifest.ts';

const roots = { online: '/releases/v1/online/aaa111', assets: '/releases/v1/assets/ggg777' };
const manifest = { contractVersion: 2, releaseId: '20260713T000000Z-abc1234', roots };

test('a release is its id and the two folders the site reads', () => {
  const whole = { ...manifest, roots: { ...roots, trends: '/releases/v1/trends/bbb222' }, events: {} };
  assert.deepEqual(readRelease(whole), { releaseId: manifest.releaseId, roots });
});

test('a manifest of another version, or without both immutable folders, is refused', () => {
  for (const broken of [
    null,
    'manifest',
    { ...manifest, contractVersion: 1 },
    { ...manifest, releaseId: undefined },
    { ...manifest, roots: null },
    { ...manifest, roots: { online: roots.online } },
    { ...manifest, roots: { ...roots, online: 'reports/Online - Last 14 Days' } },
    { ...manifest, roots: { ...roots, assets: '/releases/v1/assets/ggg777/' } }
  ]) {
    assert.equal(readRelease(broken), null, JSON.stringify(broken));
  }
});
