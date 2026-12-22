/* @refresh reload */
import { render } from 'solid-js/web';
import { Navigate, Route, Router } from '@solidjs/router';

import './styles/fonts.css';
import '@ciphermaniac/design/tokens.css';
import '@ciphermaniac/design/base.css';
import './styles/global.css';
import '@ciphermaniac/design/primitives.css';
import './styles/components.css';

import { App } from './app';
import { NotFoundPage } from './pages/NotFoundPage';
// Every page here is a tournament page: loaded with the shell, not after it.
import { TournamentsPage } from './pages/TournamentsPage';
import { installPreloadRecovery } from './lib/preloadRecovery';
import { initTheme } from './lib/theme';
import { initLocale } from './lib/i18n';
import { initEventMemory } from './lib/tournament/sessionMemory';

// A deploy replaces every content-hashed chunk, so a tab that predates it will
// fail the next lazy route's preload. Recover before any route can hit it.
installPreloadRecovery();

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('#root');
}

// Before render: an attribute swap after first paint is a visible flash.
initTheme();
initEventMemory();

/** How long the app waits for a stylesheet that stalls or failed before it draws without. */
const STYLE_WAIT_MS = 5_000;

// index.html doesn't hold its first paint for the stylesheet, so the app waits for it here. A preload that hasn't come
// by then is made the stylesheet anyway: a route's import would otherwise ask for its own and wait on that.
const styled = new Promise<void>(settled => {
  const sheet = () => document.querySelector<HTMLLinkElement>('link[data-sheet]');
  const check = () => {
    if (!sheet() || sheet()?.sheet) {
      settled();
    }
  };
  document.addEventListener('load', check, true);
  check();
  setTimeout(() => {
    sheet()?.setAttribute('rel', 'stylesheet');
    settled();
  }, STYLE_WAIT_MS);
});

// Language before render too: the catalog is read as each string renders, so
// it has to be in hand first. English settles at once, with no request.
void Promise.all([initLocale(), styled]).then(() => {
  // index.html's first paint gives way to the same head and loading blocks, now live.
  const focused = rootEl.contains(document.activeElement);
  rootEl.textContent = '';
  // From here someone may be at work on the page: index.html no longer reloads it.
  window.cmStarted();
  render(
    () => (
      <Router root={App}>
        {/* The home page moved from /host to the root; old links keep their query. */}
        <Route path='/host' component={() => <Navigate href={({ location }) => `/${location.search}`} />} />
        {/* One route for every tournament page: see TournamentsPage for why. */}
        <Route
          path={[
            '/',
            '/host/:code',
            '/t/:code',
            '/settings',
            '/sign-in',
            '/create-account',
            '/account',
            '/history',
            '/u/:handle',
            '/apply',
            '/welcome',
            '/privacy',
            '/terms',
            '/admin',
            '/stores/:id',
            '/stores/:id/settings'
          ]}
          component={TournamentsPage}
        />
        <Route path='*' component={NotFoundPage} />
      </Router>
    ),
    rootEl
  );
  if (focused) {
    rootEl.querySelector<HTMLElement>('.site-head-name')?.focus({ preventScroll: true });
  }
});
