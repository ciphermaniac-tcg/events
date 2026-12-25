import type { ExhaustiveDataCollection } from '@sentry/cloudflare';

/** Where the functions' errors go. With no SENTRY_DSN (local, tests, previews) Sentry stays off. */
export interface SentryEnv {
  SENTRY_DSN?: string;
  ENVIRONMENT?: string;
}

/** Nothing about a visitor: no IP, cookies, headers, bodies, query values or local variables. */
const dataCollection: ExhaustiveDataCollection = {
  userInfo: false,
  cookies: false,
  httpHeaders: false,
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
  frameContextLines: 5
};

/** Errors only: tracing would have Sentry wrap every request (see functions/api/_middleware.ts). */
export function sentryOptions(env: SentryEnv) {
  return {
    dsn: env.SENTRY_DSN,
    environment: env.ENVIRONMENT ?? 'development',
    dataCollection,
    // No breadcrumbs: console lines and outgoing URLs can carry what a visitor typed or who they are.
    maxBreadcrumbs: 0,
    // No trace headers on requests to Clerk and the sign-in providers.
    tracePropagationTargets: [],
    // A visitor closing the tab mid-request is not a bug.
    ignoreErrors: [/^AbortError\b/, /The operation was aborted/, /Network connection lost/]
  };
}
