/**
 * /welcome: the age check a new sign-up waits on before it has an account
 * (functions/api/auth/age.ts), with the username and name it may start with.
 * The birth date goes to the server, which keeps the year alone and only for
 * someone 16 or older; anyone younger is told so and nothing about them is
 * kept. Signed in, it is instead a sign-in's ask for the username, name or
 * Player ID the account is missing (functions/api/me/setup.ts), which "Not
 * now" skips until the next sign-in. Nothing but the birth date is required.
 * Once through, the page goes where sign-in started.
 */

import { A, useLocation, useNavigate } from '@solidjs/router';
import { createResource, createSignal, type JSX, Match, Show, Switch } from 'solid-js';
import { type AccountSetup, ApiError, call, errorText, json, type Me, setUpAccount } from '../../lib/tournament/api';
import { latestValue } from '../../lib/resource';
import { ownPath } from '../../lib/ownPath';
import { createAction } from './action';
import { ErrorLine, Field } from './Field';
import { t } from '../../lib/i18n';
import { MAIN_SITE } from '../../lib/constants';
import { TournamentHero } from './Hero';
import { session, setSession } from './session';
import { SessionGate } from './SessionGate';
import { Skeleton } from '@ciphermaniac/design/components/Skeleton';
import '../../styles/pages/tournament-welcome.css';

type Stage = 'asking' | 'sending' | 'refused' | 'expired';

/**
 * Where an older account's offer goes once through: the `next` its sign-in
 * set (functions/lib/auth/finish.ts), when it is a path on this site. Only
 * that redirect sets it, so without one the page is the age check, even for
 * a browser still signed in to another account. This page is no way on.
 */
function offerNext(next: unknown): string | null {
  if (typeof next !== 'string') {
    return null;
  }
  const path = ownPath(next);
  return path && !/^\/welcome/i.test(path) ? path : '/';
}

/** The username and name fields, each optional. */
function SetupFields(props: { setup: AccountSetup; onSetup: (setup: AccountSetup) => void }) {
  const set = (key: keyof AccountSetup) => (event: InputEvent & { currentTarget: HTMLInputElement }) =>
    props.onSetup({ ...props.setup, [key]: event.currentTarget.value });
  return (
    <>
      <Field id='welcome-handle' label={t('Username')}>
        <input
          id='welcome-handle'
          class='tm-input tm-welcome-handle'
          autocomplete='username'
          autocapitalize='none'
          spellcheck={false}
          value={props.setup.handle}
          onInput={set('handle')}
        />
      </Field>
      <Field id='welcome-first' label={t('First name')}>
        <input
          id='welcome-first'
          class='tm-input tm-welcome-name'
          autocomplete='given-name'
          autocapitalize='words'
          value={props.setup.firstName}
          onInput={set('firstName')}
        />
      </Field>
      <Field id='welcome-last' label={t('Last name')}>
        <input
          id='welcome-last'
          class='tm-input tm-welcome-name'
          autocomplete='family-name'
          autocapitalize='words'
          value={props.setup.lastName}
          onInput={set('lastName')}
        />
      </Field>
    </>
  );
}

function Legal() {
  return (
    <p class='muted tm-welcome-legal'>
      <A href='/terms'>{t('Terms of service')}</A>
      <A href='/privacy'>{t('Privacy policy')}</A>
    </p>
  );
}

/** The age check's answer when it ends the form: too young, or the wait ran out. */
function Answer(props: { stage: Stage; error: string | null }) {
  return (
    <>
      <div class='tm-box-bar'>
        {/* The form, and the button focus was on, are gone: the answer takes focus and is read out. */}
        <p ref={el => queueMicrotask(() => el.focus())} class='tm-welcome-answer' role='alert' tabIndex={-1}>
          {props.error}
        </p>
      </div>
      <div class='tm-box-bar tm-row-actions'>
        <Show
          when={props.stage === 'expired'}
          fallback={
            <>
              {/* Too young for an account, not for events: the ways on are the 404 page's. */}
              <a class='btn btn-secondary' href={`${MAIN_SITE}/tools/event-locator`}>
                {t('Find an event')}
              </a>
              <A class='btn btn-ghost' href='/'>
                {t('Go home')}
              </A>
            </>
          }
        >
          <A class='btn btn-secondary' href='/settings'>
            {t('Sign in')}
          </A>
        </Show>
      </div>
    </>
  );
}

function stageFor(err: unknown): Stage {
  const status = err instanceof ApiError ? err.status : 0;
  return status === 403 ? 'refused' : status === 410 ? 'expired' : 'asking';
}

/** A new sign-up: username, name and the age check, which makes the account. */
function NewAccount() {
  const [setup, setSetup] = createSignal<AccountSetup>({ handle: '', firstName: '', lastName: '' });
  const [birthDate, setBirthDate] = createSignal('');
  const [stage, setStage] = createSignal<Stage>('asking');
  const [error, setError] = createSignal<string | null>(null);
  const fail = (err: unknown) => {
    setStage(stageFor(err));
    setError(errorText(err));
  };
  // Without a sign-up waiting, the form could only end at sign-in: that is asked for first.
  const [waiting] = createResource(() =>
    call('/api/auth/age').then(
      () => true,
      (err: unknown) => (err instanceof ApiError && err.status === 410 ? fail(err) : true)
    )
  );

  async function send(event: SubmitEvent) {
    event.preventDefault();
    setStage('sending');
    setError(null);
    try {
      const body = { ...setup(), birthDate: birthDate() };
      const { next } = await call<{ next: string }>('/api/auth/age', json('POST', body));
      // A full load, so every part of the page reads the new session.
      window.location.assign(next);
    } catch (err) {
      fail(err);
    }
  }

  return (
    <Page title={t('Set up your account')}>
      <Switch fallback={<Skeleton height='240px' />}>
        <Match when={stage() === 'refused' || stage() === 'expired'}>
          <Answer stage={stage()} error={error()} />
        </Match>
        <Match when={waiting()}>
          <form class='tm-box-bar tm-welcome-form' onSubmit={event => void send(event)}>
            <SetupFields setup={setup()} onSetup={setSetup} />
            <Field id='welcome-birth' label={t('Birth date')}>
              <input
                id='welcome-birth'
                class='tm-input tm-welcome-date'
                type='date'
                required
                autocomplete='bday'
                value={birthDate()}
                onInput={event => setBirthDate(event.currentTarget.value)}
              />
            </Field>
            <div class='tm-welcome-actions'>
              <button type='submit' class='btn btn-primary' disabled={stage() === 'sending'}>
                {t('Continue')}
              </button>
            </div>
            <ErrorLine message={error()} />
          </form>
        </Match>
      </Switch>
    </Page>
  );
}

/** A sign-in's ask for the username, name or Player ID the account is missing; "Not now" skips it until the next. */
function ExistingAccount(props: { user: Me; next: string }) {
  // eslint-disable-next-line solid/reactivity -- the form edits a copy of the account it opened with
  const { handle, firstName, lastName, popId } = props.user;
  const [setup, setSetup] = createSignal<AccountSetup>({
    handle,
    firstName: firstName ?? '',
    lastName: lastName ?? ''
  });
  const action = createAction({ staysBusy: true });
  const navigate = useNavigate();

  async function send(given: AccountSetup | Record<string, never>) {
    const { user, next } = props;
    const answer = await action.run(() => setUpAccount(given));
    if (answer) {
      setSession(previous => previous && { ...previous, user: { ...user, ...answer.user } });
      navigate(next, { replace: true });
    }
  }

  return (
    <Page title={t('Finish your account')}>
      <form
        class='tm-box-bar tm-welcome-form'
        onSubmit={event => {
          event.preventDefault();
          void send(setup());
        }}
      >
        <SetupFields setup={setup()} onSetup={setSetup} />
        {/* Only an empty one: changing a Player ID is the profile's, which lets go of the old one's players. */}
        <Show when={!popId}>
          <Field id='welcome-pop' label={t('Player ID')}>
            <input
              id='welcome-pop'
              class='tm-input'
              inputmode='numeric'
              value={setup().popId ?? ''}
              onInput={event => setSetup({ ...setup(), popId: event.currentTarget.value })}
            />
          </Field>
        </Show>
        <div class='tm-welcome-actions'>
          <button type='submit' class='btn btn-primary' disabled={action.busy()}>
            {t('Save')}
          </button>
          <button type='button' class='btn btn-ghost' disabled={action.busy()} onClick={() => void send({})}>
            {t('Not now')}
          </button>
        </div>
        <ErrorLine message={action.error()} />
      </form>
    </Page>
  );
}

function Page(props: { title: string; children: JSX.Element }) {
  return (
    <>
      <TournamentHero title={props.title} trail={false} />
      <section class='tm-box'>{props.children}</section>
      <Legal />
    </>
  );
}

export function WelcomePage() {
  const location = useLocation();
  // Only a skeleton until the session answers, so an older account never glimpses the age check first.
  const offer = () => {
    const answer = latestValue(session);
    const next = offerNext(location.query.next);
    return answer?.user && next ? { user: answer.user, next } : null;
  };
  return (
    <div class='tm-page tm-narrow'>
      <SessionGate>
        {() => (
          <Show when={offer()} fallback={<NewAccount />}>
            {asked => <ExistingAccount user={asked().user} next={asked().next} />}
          </Show>
        )}
      </SessionGate>
    </div>
  );
}
