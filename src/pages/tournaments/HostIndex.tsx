/**
 * /: for someone signed out, the home page (HostHome: what running an
 * event here is, and sign-in for organizers). Signed in, the dashboard (see
 * Dashboard), whose Organizing tab is the organizer's events (see Organizer).
 * Most first visits are signed out, so the home page comes with this file, and
 * nobody signed out fetches the dashboard's code.
 */

import { useNavigate } from '@solidjs/router';
import { onMount, Show } from 'solid-js';
import { pageTitle } from '../../lib/title';
import { lazyChunk } from '../../lib/preloadRecovery';
import { keptSession } from '../../lib/tournament/accountMemory';
import { HostHome } from './HostHome';
import { SessionGate } from './SessionGate';

const loadOrganizer = () => import('./Organizer');
// The Organizing tab's code is asked for beside the dashboard that opens it, not after.
const loadDashboard = () => {
  void loadOrganizer().catch(() => undefined);
  return import('./Dashboard');
};
const Dashboard = lazyChunk(() => loadDashboard().then(m => ({ default: m.Dashboard })));
const Organizer = lazyChunk(() => loadOrganizer().then(m => ({ default: m.Organizer })));

// Whether the root shows the dashboard waits on who is signed in. A tab that
// was signed in asks for it while that answer is on its way.
if (window.location.pathname === '/' && keptSession()?.user) {
  void loadDashboard().catch(() => undefined);
}

export function HostIndex() {
  const navigate = useNavigate();
  onMount(() => {
    document.title = pageTitle();
  });
  // In place of the setup, so Back from the new event finds the lists rather than the form again.
  const opened = (code: string) => navigate(`/host/${code}`, { replace: true });
  return (
    <div class='tm-page'>
      <SessionGate>
        {s => (
          <Show when={s().user} fallback={<HostHome />}>
            {/* Keyed on the account: a kept session can give way to another one. */}
            {user => (
              <Show when={user().id} keyed>
                {account => (
                  <Dashboard
                    account={account}
                    user={user()}
                    organizing={(events, application) => (
                      <Organizer events={events} application={application} onOpened={opened} />
                    )}
                  />
                )}
              </Show>
            )}
          </Show>
        )}
      </SessionGate>
    </div>
  );
}
