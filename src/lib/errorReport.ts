import { warmChunks } from './preloadRecovery';

/**
 * Logs an error and sends it to Sentry. Sentry's client loads only when the
 * first error does, so a visit that never fails downloads none of it. It loads
 * as a warmed chunk: one that fails to arrive is dropped, and never reloads the
 * page under someone. A missing error is a cross-origin "Script error.", which
 * nobody can act on.
 */
export function reportError(error: unknown): void {
  console.error(error);
  if (globalThis.SENTRY_DSN && error != null) {
    warmChunks([() => import('./sentry').then(sentry => sentry.report(error))]);
  }
}

// Uncaught errors and rejections; render errors come from the error boundaries.
if (globalThis.SENTRY_DSN) {
  addEventListener('error', event => reportError(event.error));
  addEventListener('unhandledrejection', event => reportError(event.reason));
}
