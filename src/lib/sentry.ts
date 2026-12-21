import {
  BrowserClient,
  captureException,
  dedupeIntegration,
  defaultStackParser,
  eventFiltersIntegration,
  getCurrentScope,
  httpContextIntegration,
  linkedErrorsIntegration,
  makeFetchTransport
} from '@sentry/browser';

let client: BrowserClient | undefined;

/** Errors only, and nothing about the visitor: no IP, user agent, cookies or query values. */
function start(): void {
  client = new BrowserClient({
    dsn: globalThis.SENTRY_DSN,
    // One release for every deploy: content-hashed file names already tell builds apart for the source maps.
    release: 'web',
    environment: location.hostname === 'events.ciphermaniac.com' ? 'production' : 'development',
    transport: makeFetchTransport,
    stackParser: defaultStackParser,
    integrations: [dedupeIntegration(), linkedErrorsIntegration(), httpContextIntegration(), eventFiltersIntegration()],
    dataCollection: { userInfo: false, cookies: false, httpHeaders: false, urlQueryParams: false },
    // Only the site's own code: browser extensions and other sites' scripts are not ours to fix.
    allowUrls: [location.origin],
    // Lost Wi-Fi, a closed tab, or a deploy that replaced a chunk: the app already recovers from each.
    ignoreErrors: [
      /^AbortError\b/,
      /^Failed to fetch$/,
      'A chunk did not load',
      'Unable to preload CSS',
      'NetworkError when attempting to fetch resource',
      'Load failed',
      'dynamically imported module',
      'Importing a module script failed',
      'ResizeObserver loop'
    ]
  });
  getCurrentScope().setClient(client);
  client.init();
}

export function report(error: unknown): void {
  if (!client) {
    start();
  }
  captureException(error);
}
