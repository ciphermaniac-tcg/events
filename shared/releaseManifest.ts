/**
 * The main site's data release, as this site reads it: two folders whose
 * files never change. The main site checks the rest of its manifest.
 * @module shared/releaseManifest
 */

export type ReleaseScope = 'online' | 'assets';

export interface Release {
  releaseId: string;
  /** Scope to its immutable folder, e.g. "/releases/v1/online/abc123". */
  roots: Record<ReleaseScope, string>;
}

const isRoot = (path: unknown): path is string =>
  typeof path === 'string' && path.startsWith('/releases/v1/') && !path.endsWith('/');

/** The release a manifest describes, or null when it is not one this site can read. */
export function readRelease(value: unknown): Release | null {
  const { contractVersion, releaseId, roots } = (value ?? {}) as Record<string, unknown>;
  const { online, assets } = (roots ?? {}) as Record<string, unknown>;
  return contractVersion === 2 && typeof releaseId === 'string' && isRoot(online) && isRoot(assets)
    ? { releaseId, roots: { online, assets } }
    : null;
}
