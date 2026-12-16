/**
 * The events site's head: a slim dark bar, as the main site's, with the
 * site's name and who is signed in. Signed out, the way to sign in: the
 * sign-in page, which comes back to the page it was asked from; none on the
 * sign-in page itself, or at the age check, which is the middle of signing up.
 * @module components/SiteHead
 */

import { A, useLocation } from '@solidjs/router';
import { createMemo, ErrorBoundary, on, Show } from 'solid-js';
import { lazyChunk } from '../lib/preloadRecovery';
import { browserMemoryKeys } from '../lib/tournament/browserMemory';
import { t } from '../lib/i18n';
import { latestValue } from '../lib/resource';
import { AccountMenu } from '../pages/tournaments/AccountMenu';
import { pendingApplications } from '../pages/tournaments/pendingApplications';
import { session } from '../pages/tournaments/session';

const CurrentEvent = lazyChunk(() => import('./CurrentEvent').then(m => ({ default: m.CurrentEvent })));

export function SiteHead() {
  const location = useLocation();
  const answer = () => latestValue(session);
  // Signed out, only a device that said who it was at an event has one to lead back to.
  const follows = createMemo(
    on(
      () => location.pathname,
      () => browserMemoryKeys(/^cm-tournament-me:/).length > 0
    )
  );
  // Whose events the row reads: the account's, the device's, or none to read.
  const reader = createMemo(() => {
    const read = answer();
    // The big screen and a stream overlay show no head, so nothing to read for one.
    if (!read || location.query.screen === '1' || location.query.stream !== undefined) {
      return undefined;
    }
    return read.user ? `account:${read.user.id}` : follows() ? 'device' : undefined;
  });
  // From making an account, signing in instead goes back where that was headed.
  const next = () =>
    location.pathname === '/create-account'
      ? String(location.query.next ?? '/')
      : `${location.pathname}${location.search}`;
  return (
    <>
      <header class='site-head head-bar'>
        <div class='site-head-row'>
          <A href='/' class='site-head-name'>
            <img src='/logo.svg' alt='' width='20' height='24' />
            <span>
              Ciphermaniac <small>Events</small>
            </span>
          </A>
          <Show when={location.pathname !== '/welcome' && answer()}>
            {read => (
              <Show
                when={read().user}
                fallback={
                  <Show when={location.pathname !== '/sign-in'}>
                    <A
                      class='btn btn-secondary site-head-signin'
                      href={`/sign-in?${new URLSearchParams({ next: next() })}`}
                    >
                      {t('Sign in')}
                    </A>
                  </Show>
                }
              >
                {user => <AccountMenu user={user()} pending={pendingApplications()} />}
              </Show>
            )}
          </Show>
        </div>
      </header>
      {/* A row that fails to load leaves the page as it was. */}
      <ErrorBoundary fallback={null}>
        <Show when={reader()} keyed>
          {who => <CurrentEvent account={who === 'device' ? null : who.slice('account:'.length)} />}
        </Show>
      </ErrorBoundary>
    </>
  );
}
