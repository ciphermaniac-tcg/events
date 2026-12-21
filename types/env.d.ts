/** The build-time origins a fixture or demo build points elsewhere. */
interface ImportMetaEnv {
  readonly VITE_DATA_ORIGIN?: string;
  readonly VITE_EVENTS_DATA_ORIGIN?: string;
}

/** Where the browser reports errors: replaced at build time (vite.config.ts), set by hand in tests. */
// eslint-disable-next-line no-var, vars-on-top -- only a var declaration puts it on globalThis's type
declare var SENTRY_DSN: string | undefined;
