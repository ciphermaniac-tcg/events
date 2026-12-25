/**
 * HTTP transport for the browser data layer.
 *
 * Its own module so the fetch and dedupe behavior, which every page depends
 * on, has a seam. The dependencies that made it untestable are now parameters:
 * `fetch`, release-path resolution, and missing-release-body recovery.
 *
 * There is no DI framework here and there should not be one. {@link createDataClient}
 * is a factory over a small options bag; the module-level default instance is
 * wired to the real globals and is what the rest of the data layer uses.
 * @module src/lib/data/client
 */

import { recoverFromMissingReleaseBody, resolveDataPath } from '../releaseClient';

import { R2_ORIGIN as R2_BASE } from '../constants';

export interface DataClientOptions {
  /** Transport. Defaults to the global `fetch`. */
  fetch?: typeof globalThis.fetch;
  /**
   * Legacy path → path to actually fetch. Defaults to the current release
   * resolver, which is a no-op when no release could be read.
   */
  resolvePath?: (path: string) => string | Promise<string>;
  /**
   * Handle a 404 on a resolved path. Returns true when it started a recovery
   * navigation (a missing immutable release body), in which case the request
   * never resolves.
   */
  recoverFromMissingBody?: (resolvedPath: string) => boolean;
}

export interface DataClient {
  /** Fetch JSON from R2; rejects on any non-OK response. */
  fetchJson: <T>(path: string) => Promise<T>;
}

/**
 * Build a data client.
 *
 * Each file is downloaded once a page. A REJECTED request is forgotten, so a
 * user-triggered retry gets a real fetch rather than a remembered failure.
 * @param options - Injectable dependencies; every one has a production default
 * @returns The client
 */
export function createDataClient(options: DataClientOptions = {}): DataClient {
  const {
    fetch: fetchImpl = (...args: Parameters<typeof globalThis.fetch>) => globalThis.fetch(...args),
    resolvePath = resolveDataPath,
    recoverFromMissingBody = recoverFromMissingReleaseBody
  } = options;

  const requests = new Map<string, Promise<unknown>>();

  async function read<T>(url: string, resolvedPath: string): Promise<T> {
    const response = await fetchImpl(url, { mode: 'cors' });
    if (response.ok) {
      return (await response.json()) as T;
    }
    // A 404 on an IMMUTABLE release body is corruption, not a miss: recover
    // with one controlled reload (adopt a newer release) rather than mixing a
    // legacy generation into this document.
    if (response.status === 404 && recoverFromMissingBody(resolvedPath)) {
      return new Promise<T>(() => {}); // navigation underway; never resolves
    }
    // An unread body holds the request open, and with it the page's network idle.
    void response.body?.cancel();
    throw new Error(`Failed to fetch ${url}: ${response.status} ${response.statusText}`);
  }

  async function fetchJson<T>(path: string): Promise<T> {
    // Release-aware resolution: rewrites scope paths to their immutable release
    // roots, or a no-op when no release could be read.
    const resolvedPath = await resolvePath(path);
    const url = `${R2_BASE}${resolvedPath}`;
    let request = requests.get(url);
    if (!request) {
      request = read<T>(url, resolvedPath);
      requests.set(url, request);
      request.catch(() => requests.delete(url));
    }
    return request as Promise<T>;
  }

  return { fetchJson };
}

/** The application's client, wired to the real globals. */
export const dataClient = createDataClient();
