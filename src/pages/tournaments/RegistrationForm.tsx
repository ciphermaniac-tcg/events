/**
 * Registering for an event from its page, with no account. A sanctioned
 * event asks for the Player ID first: one already registered asks its birth
 * year, which opens that registration from any device; any other goes on to
 * the name and birth year, and registers. An unsanctioned event asks for the
 * name: the player of exactly that name opens on the device that registered
 * them; one named a slip from it, or two named alike, are asked about first,
 * with registering the name as typed always offered; nobody found registers
 * someone new.
 *
 * A registration hands its decklist in on paper to staff at the event, or
 * pasted here from TCG Live. The paste is read as it is typed, so a list
 * short a card says so before it is sent, and sending one with problems asks
 * first. Its menu changes the name, starts again for someone else, or
 * withdraws from the event. The device remembers whose registration it holds
 * (see decklistMemory.ts), so coming back opens it.
 */

import { createEffect, createMemo, createSignal, For, type JSX, Match, on, Show, Switch } from 'solid-js';
import { mayBeUnder13 } from '../../../shared/accounts/age';
import { type DeckSection, parseDecklist } from '../../../shared/tournament/decklist';
import { isPopId, type PlayerProfile, profileErrors } from '../../../shared/tournament/profile';
import type { Decklist, DeckMode, MyRegistration, NamedPlayer } from '../../../shared/tournament/view';
import { birthYear, divisionFor } from '../../../shared/tournament/divisions';
import type { Division } from '../../../shared/tournament/types';
import {
  ApiError,
  errorText,
  lookUpRegistration,
  type Me,
  saveProfile,
  submitRegistration,
  withdrawRegistration
} from '../../lib/tournament/api';
import { latestValue } from '../../lib/resource';
import { intlLocale, msg, t, tn, translateMessage } from '../../lib/i18n';
import { ConfirmAction } from './ConfirmAction';
import { ContactLink } from './ContactLink';
import { ErrorLine, Field } from './Field';
import { OptionsMenu } from './OptionsMenu';
import { birthDateFor, BirthYearInput, birthYearOf, emptyProfile, PlayerIdInput } from './ProfileFields';
import { session, setSession } from './session';
import { recall, remember } from './decklistMemory';
import { PlayerIdTip } from './PlayerIdTip';

export interface RegistrationProps {
  code: string;
  sanctioned: boolean;
  /** The start as players read it, which is when changes close; null when the organizer set none. */
  closes: string | null;
  /** The event's own list is at its cap, so nobody new can register. */
  full: boolean;
  /** The registration this device or account already holds, once read; it opens straight away. */
  mine: Decklist | null;
  /** Whether a registration may be withdrawn now: only before round 1 is paired (see canRegister). */
  withdrawable: boolean;
  /** Whether the event takes decklists; when not, there is nothing to choose and a registration goes as one with no list sent. */
  lists: boolean;
  /** A line over the first step, saying who the form is still open to. */
  note?: string;
  /** The season the event is in, which places a birth year in its division. */
  season: number;
  /** Whether a registration may still correct its birth year: before round 1, at a sanctioned event paired here. */
  years: boolean;
  /** The registration this device now holds, once one is sent or let go (null), for the page's Registered card. */
  onHeld?: (list: Decklist | null) => void;
}

/** The division a birth year places the player in, said under the field as it is typed. */
const DIVISION_NAMES: Record<Division, string> = {
  junior: msg('Junior Division'),
  senior: msg('Seniors Division'),
  masters: msg('Masters Division')
};

type Step = 'lookup' | 'prove' | 'pick' | 'new' | 'edit' | 'withdrawn';

/** What registering as the account sends: its name, and its Player ID and birth year, or those typed where it lacks them. */
function asAccount(user: Me | null, typed: PlayerProfile): PlayerProfile {
  return user
    ? {
        firstName: user.firstName ?? '',
        lastName: user.lastName ?? '',
        popId: user.popId || typed.popId,
        birthDate: user.birthDate || typed.birthDate
      }
    : typed;
}

/** The signed-in account, when it has the name a registration of its own goes under. */
function account(): Me | null {
  const user = latestValue(session)?.user;
  return user?.firstName?.trim() && user.lastName?.trim() ? user : null;
}

const nameKey = (names: NamedPlayer) => `${names.firstName.trim()}|${names.lastName.trim()}`.toLowerCase();

/**
 * At an unsanctioned event, what a name's lookup found: the device's own
 * registration, or the one of exactly that name, to open; names like it, to
 * ask about; or null for nobody.
 */
function nameFound(
  found: MyRegistration,
  typed: NamedPlayer
): { player: NamedPlayer; list: Decklist | null } | { near: NamedPlayer[] } | null {
  const near = found.matches ?? [];
  // Only the name exactly as typed opens straight away: a slip from it may be someone else's registration.
  const same = near.length === 1 ? near.find(player => player.sameName) : undefined;
  if (found.mine) {
    return { player: found.mine, list: found.mine };
  }
  if (same) {
    return { player: { firstName: same.firstName, lastName: typed.lastName }, list: null };
  }
  return near.length > 0 ? { near } : null;
}

/** What a save did: changed a registration, or made one, which the page's Registered card shows (`carded`) instead of the form. */
type Saved = 'edit' | 'new' | 'carded';

/** The Registered card shows before round 1 (`open`), for a player the event's list took. */
const savedAs = (editing: boolean, list: Decklist, open: boolean): Saved => {
  if (editing) {
    return 'edit';
  }
  return open && list.registered ? 'carded' : 'new';
};

/**
 * "Save ID to my profile": the account taking the registration's Player ID,
 * and nothing else of it; refused when another account holds it. Offered only
 * on a registration the form sent as the account (`offered`), under its name,
 * while its Player ID is not this one yet. A registration the device held
 * before proves no more than that it was sent from here, so a reload offers
 * nothing. An account without a birth year has none to save it with.
 */
function createAccountSave(form: {
  offered: () => boolean;
  profile: () => PlayerProfile;
  run: (task: () => Promise<void>) => Promise<void>;
}) {
  const [accountSaved, setAccountSaved] = createSignal(false);
  const offerSave = () => {
    const user = account();
    const named = user?.birthDate && nameKey(form.profile()) === nameKey(asAccount(user, form.profile()));
    return form.offered() && Boolean(named) && user?.popId !== form.profile().popId;
  };
  async function saveToAccountTask() {
    if (offerSave()) {
      const { user } = await saveProfile({ ...asAccount(account(), form.profile()), popId: form.profile().popId });
      setSession(prev => (prev ? { ...prev, user } : prev));
      setAccountSaved(true);
    }
  }
  return { offerSave, accountSaved, saveToAccount: () => form.run(saveToAccountTask) };
}

/** The registration's state and what it can do, apart from how it is drawn. */
function createRegistration(props: RegistrationProps) {
  // eslint-disable-next-line solid/reactivity -- the form opens on the registration the page read once
  const held = props.mine;
  const [step, setStep] = createSignal<Step>(held ? 'edit' : 'lookup');
  const [profile, setProfile] = createSignal<PlayerProfile>(
    held
      ? { popId: held.popId, firstName: held.firstName, lastName: held.lastName, birthDate: held.birthDate }
      : emptyProfile(latestValue(session)?.user)
  );
  // The names the registration is kept under, which a rename at an unsanctioned event moves it from.
  const [kept, setKept] = createSignal<NamedPlayer | null>(held);
  /** The birth year the registration was opened or last saved with, which a correction proves the Player ID by. */
  let heldYear = birthYearOf(held?.birthDate ?? '');
  const [chosen, setMode] = createSignal<DeckMode | null>(held?.mode ?? null);
  const mode = () => (props.lists ? chosen() : 'paper');
  const [deck, setDeck] = createSignal(held?.deck ?? '');
  const [matches, setMatches] = createSignal<NamedPlayer[]>([]);
  const [naming, setNaming] = createSignal(false);
  const [saved, setSaved] = createSignal<Saved | null>(null);
  // Whether anything changed since the registration was opened or last saved.
  const [changed, setChanged] = createSignal(false);
  const [withdrawing, setWithdrawing] = createSignal(false);
  // Whether the registration shown is this device's own, and starting again for someone else was asked about.
  const [own, setOwn] = createSignal(held !== null);
  const [leaving, setLeaving] = createSignal(false);
  const [refusedFull, setRefusedFull] = createSignal(false);
  // The account's save was refused because another account holds the Player ID, which only we can settle.
  const [idTaken, setIdTaken] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const parsed = createMemo(() => parseDecklist(deck()));
  const token = () => recall(props.code)?.token ?? '';
  // Someone else was asked for, in place of the signed-in account's own registration.
  const [other, setOther] = createSignal(false);
  // Whether the registration shown was sent by this form as the account's own (see offerSave).
  const [madeAsAccount, setMadeAsAccount] = createSignal(false);
  /**
   * Registering as the account, which the player chose by not asking for
   * someone else: its name, and its Player ID and birth year where it has
   * them, the fields under the head standing in for those it lacks.
   */
  const self = () => (step() === 'lookup' && !other() ? account() : null);
  const registrant = () => asAccount(self(), profile());
  const hold = (list: Decklist | null) => props.onHeld?.(list);
  // A player under 13 registers with staff (see shared/accounts/age.ts), so the year typed says so at once.
  const young = () => {
    const year = birthYearOf(registrant().birthDate);
    return props.sanctioned && /^\d{4}$/.test(year) && mayBeUnder13(Number(year), new Date());
  };

  const edit =
    <T,>(set: (value: T) => void) =>
    (value: T) => {
      setSaved(null);
      setChanged(true);
      set(value);
    };
  const setField = (key: keyof PlayerProfile, value: string) => edit(setProfile)({ ...profile(), [key]: value });

  async function run(task: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await task();
    } catch (err) {
      setRefusedFull(err instanceof ApiError && err.body?.full === true);
      setIdTaken(err instanceof ApiError && err.body?.popIdTaken === true);
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  /** A registration found: its player's names, and its list unless one was chosen before the name was checked (see save). */
  function open(found: NamedPlayer, list: Decklist | null) {
    const chosen = mode() !== null;
    heldYear = birthYearOf(profile().birthDate);
    setProfile(prev => ({ ...prev, firstName: found.firstName, lastName: found.lastName }));
    setKept(found);
    setMode(chosen ? mode() : (list?.mode ?? null));
    setDeck(chosen ? deck() : (list?.deck ?? ''));
    setOwn(list !== null);
    setChanged(chosen);
    setStep('edit');
  }

  function startNew(names: NamedPlayer | null = null) {
    setKept(null);
    if (names) {
      setProfile(prev => ({ ...prev, ...names }));
    }
    // Its name was looked up, or the player chose it as typed: registering it asks no more.
    cleared = nameKey(profile());
    setStep('new');
  }

  // The names the registration starts new with, which registering does not look up again.
  let cleared = '';
  /** At an unsanctioned event, what the name being registered finds (see nameFound); false for nobody. */
  async function lookUpName(): Promise<boolean> {
    setProfile(registrant());
    const found = nameFound(await lookUpRegistration(props.code, profile(), { token: token() }), profile());
    if (found && 'near' in found) {
      setMatches(found.near);
      setStep('pick');
    } else if (found) {
      open(found.player, found.list);
    }
    return found !== null;
  }

  /** The Player ID, or the name, typed: what it finds decides the next step. */
  async function lookTask() {
    if (props.sanctioned) {
      const found = await lookUpRegistration(props.code, profile(), { token: token() });
      setStep(found.known ? 'prove' : 'new');
    } else if (!(await lookUpName())) {
      startNew();
    }
  }
  const look = () => run(lookTask);

  /** The birth year of a registered Player ID, which opens its registration. */
  async function proveTask() {
    const year = birthYearOf(profile().birthDate);
    const found = await lookUpRegistration(props.code, profile(), { birthYear: year });
    if (found.player) {
      open(found.player, found.mine);
    }
  }
  const prove = () => run(proveTask);

  /**
   * A year changed here goes as a correction, with the year it corrects as
   * proof; an untouched field sends none, so a year staff corrected since stays.
   */
  const yearCorrection = (sent: PlayerProfile) =>
    props.years && heldYear && birthYearOf(sent.birthDate) !== heldYear ? { wasYear: heldYear } : {};
  /** A new registration at an unsanctioned event has its name checked first, as one typed signed out does. */
  async function checkedSaveTask() {
    if (props.sanctioned || kept() !== null || nameKey(registrant()) === cleared || !(await lookUpName())) {
      await saveTask();
    }
  }
  /** The list as a save sends it. */
  const listed = () => ({ mode: mode() ?? 'digital', deck: mode() === 'paper' ? '' : deck() }) as const;
  async function saveTask() {
    const before = recall(props.code);
    const sent = registrant();
    const list = listed();
    const asSelf = self() !== null;
    const own = before?.token ?? crypto.randomUUID();
    // Kept before the list goes, so a list that lands without its answer is still this device's to change.
    remember(props.code, { profile: sent, token: own });
    try {
      const was = kept();
      const result = await submitRegistration(props.code, {
        profile: sent,
        ...list,
        token: own,
        // One this form did not send as the account says so: the account's name stays its own (see decklists.ts).
        someoneElse: !(asSelf || madeAsAccount()),
        ...(was && !props.sanctioned ? { was } : {}),
        ...yearCorrection(sent)
      });
      remember(props.code, { profile: sent, token: result.token });
      hold(result.decklist);
      heldYear = birthYearOf(sent.birthDate);
      setProfile(sent);
      // A list changed while this one was out is still to be saved.
      const unsaved = listed().mode !== list.mode || listed().deck !== list.deck;
      setSaved(unsaved ? null : savedAs(step() === 'edit', result.decklist, props.withdrawable));
      setKept({ firstName: sent.firstName, lastName: sent.lastName });
      setNaming(false);
      setOwn(true);
      setChanged(unsaved);
      setMadeAsAccount(made => made || asSelf);
      setStep('edit');
    } catch (err) {
      // The server refused it, so nothing landed: the device keeps what it had. No answer (status 0) may still have landed.
      if (err instanceof ApiError && err.status >= 400 && err.status < 500) {
        remember(props.code, before);
      }
      throw err;
    }
  }
  const save = () => run(checkedSaveTask);

  async function withdrawTask() {
    // The year it was opened or saved with: one typed into Change name or year and not saved proves nothing yet.
    const proof = props.sanctioned ? { birthYear: heldYear || birthYearOf(profile().birthDate) } : { token: token() };
    await withdrawRegistration(props.code, { ...profile(), ...(kept() ?? {}) }, proof);
    remember(props.code, null);
    hold(null);
    setStep('withdrawn');
  }
  const withdraw = () => run(withdrawTask);

  const { offerSave, accountSaved, saveToAccount } = createAccountSave({
    offered: () => props.sanctioned && step() === 'edit' && madeAsAccount(),
    profile,
    run
  });

  /**
   * Someone else on this device: forget whose registration it held, and start
   * again. `fresh`, for someone else asked for from the menu: a signed-in
   * account goes straight to blank fields (see elsewhere), past its own.
   */
  function notYou(fresh = false) {
    remember(props.code, null);
    hold(null);
    heldYear = '';
    setProfile(emptyProfile());
    setKept(null);
    setMode(null);
    setDeck('');
    setSaved(null);
    setError(null);
    setNaming(false);
    setWithdrawing(false);
    setOwn(false);
    setLeaving(false);
    setMadeAsAccount(false);
    setOther(fresh && account() !== null);
    setStep(other() ? 'new' : 'lookup');
  }

  /** Someone else, from the account's own registration: blank fields, the Player ID among them at a sanctioned event. */
  function elsewhere() {
    setProfile(emptyProfile());
    setError(null);
    setMadeAsAccount(false);
    setOther(true);
    setStep('new');
  }

  /**
   * Someone else, from the menu. At an unsanctioned event the device's token
   * is the only way back to its registration (see decklists.ts), so starting
   * again asks first when it would give that up.
   */
  function someoneElse() {
    if (!props.sanctioned && own() && token()) {
      setWithdrawing(false);
      setLeaving(true);
    } else {
      notYou(true);
    }
  }

  return {
    step,
    profile,
    setField,
    mode,
    setMode: edit(setMode),
    deck,
    setDeck: edit(setDeck),
    parsed,
    matches,
    naming,
    setNaming,
    withdrawing,
    setWithdrawing,
    withdrawable: () => props.withdrawable,
    leaving,
    setLeaving,
    someoneElse,
    elsewhere,
    other,
    self,
    registrant,
    saved,
    changed,
    busy,
    error,
    idTaken,
    young,
    full: () => (step() === 'new' || self() !== null) && (props.full || refusedFull()),
    look,
    prove,
    pick: (player: NamedPlayer | null) => {
      if (!player) {
        startNew(profile());
        // Asked on the way to registering, with the list chosen: the name as typed registers.
        void (mode() !== null && save());
        return;
      }
      // The looked-up surname is shortened, so only a match whose surname is the one typed may open it.
      if (player.sameSurname) {
        open({ firstName: player.firstName, lastName: profile().lastName }, null);
        return;
      }
      // Back to the name fields with the typed names kept, so the surname can be corrected.
      setStep('lookup');
      setError(t('That last name isn’t this player’s'));
    },
    save,
    withdraw,
    notYou,
    offerSave,
    /** At an unsanctioned event, a registration the name lookup found that this device did not send. */
    unheld: () => !props.sanctioned && !own(),
    accountSaved,
    saveToAccount
  };
}

type Registration = ReturnType<typeof createRegistration>;

/** What is still missing before the registration can go, for the line under a held-back button. */
function missing(form: Registration, sanctioned: boolean): string | null {
  const problems = profileErrors(form.registrant(), sanctioned);
  const fields = [
    problems.popId && t('Player ID'),
    (problems.firstName || problems.lastName) && t('name'),
    problems.birthDate && t('birth year')
  ].filter((field): field is string => Boolean(field));
  if (fields.length > 0) {
    return t('Fill in your {fields}', { fields: new Intl.ListFormat(intlLocale()).format(fields) });
  }
  return form.mode() === 'digital' && !form.deck().trim() ? t('Paste a decklist') : null;
}

/** Enter in a step's field goes on, as its Continue does. */
const onEnter = (go: (() => void) | undefined) => (e: KeyboardEvent) => {
  if (e.key === 'Enter' && go) {
    e.preventDefault();
    go();
  }
};

function TextField(props: {
  id: string;
  label: string;
  value: string;
  autocomplete: string;
  onInput: (value: string) => void;
  onEnter?: (() => void) | undefined;
}) {
  return (
    <Field id={props.id} label={props.label}>
      <input
        id={props.id}
        class='tm-input tm-reg-input'
        value={props.value}
        maxLength={40}
        autocomplete={props.autocomplete}
        autocapitalize='words'
        onInput={e => props.onInput(e.currentTarget.value)}
        onKeyDown={e => onEnter(props.onEnter)(e)}
      />
    </Field>
  );
}

function NameFields(props: { form: Registration; onEnter?: () => void }) {
  const f = () => props.form;
  return (
    <div class='tm-reg-two'>
      <TextField
        id='reg-first'
        label={t('First name')}
        value={f().profile().firstName}
        autocomplete='given-name'
        onInput={value => f().setField('firstName', value)}
        onEnter={props.onEnter}
      />
      <TextField
        id='reg-last'
        label={t('Last name')}
        value={f().profile().lastName}
        autocomplete='family-name'
        onInput={value => f().setField('lastName', value)}
        onEnter={props.onEnter}
      />
    </div>
  );
}

/** `opens`: for a registration already made, which staff may have made for a player under 13, so age holds nothing back. */
function YearField(props: { form: Registration; onEnter?: () => void; opens?: boolean; season?: number }) {
  const error = () =>
    !props.opens && props.form.young() ? t('Players under 13 register with staff at the event.') : undefined;
  const division = () => {
    const { birthDate } = props.form.profile();
    return props.season && /^\d{4}$/.test(birthYearOf(birthDate)) && !error()
      ? t(DIVISION_NAMES[divisionFor(birthDate, props.season)])
      : null;
  };
  return (
    <>
      <Field id='reg-year' label={t('Birth year')} error={error()}>
        {control => (
          <BirthYearInput
            {...control}
            class='tm-input tm-reg-input'
            value={birthYearOf(props.form.profile().birthDate)}
            onValue={value => props.form.setField('birthDate', birthDateFor(value))}
            onKeyDown={onEnter(props.onEnter)}
          />
        )}
      </Field>
      <Show when={division()}>{name => <p class='tm-reg-note tm-reg-division'>{name()}</p>}</Show>
    </>
  );
}

function PopField(props: { form: Registration; onEnter?: () => void }) {
  return (
    <Field id='reg-pop' label={t('Player ID')} tip={<PlayerIdTip />}>
      <PlayerIdInput
        id='reg-pop'
        class='tm-input tm-reg-input'
        value={props.form.profile().popId}
        onValue={value => props.form.setField('popId', value)}
        onKeyDown={onEnter(props.onEnter)}
      />
    </Field>
  );
}

/** Step one: the Player ID, or at an unsanctioned event the name, and Continue. */
function Lookup(props: { form: Registration; sanctioned: boolean; note?: string }) {
  const f = () => props.form;
  const ready = () =>
    props.sanctioned
      ? isPopId(f().profile().popId.trim())
      : Boolean(f().profile().firstName.trim() && f().profile().lastName.trim());
  const go = () => {
    if (ready() && !f().busy()) {
      void f().look();
    }
  };
  return (
    <section class='tm-box tm-reg'>
      <div class='tm-box-bar tm-reg-stack'>
        <Show when={props.note}>{note => <p class='tm-reg-note'>{note()}</p>}</Show>
        <Show when={props.sanctioned} fallback={<NameFields form={f()} onEnter={go} />}>
          <PopField form={f()} onEnter={go} />
        </Show>
        <button type='button' class='btn btn-primary tm-reg-wide' disabled={!ready() || f().busy()} onClick={go}>
          {t('Continue')}
        </button>
        <ErrorLine message={f().error()} />
      </div>
    </section>
  );
}

/**
 * Who the registration is, with the menu that changes the name, starts again
 * or withdraws; before there is one, the way back to the first step, named
 * for what it changes there (`back`).
 */
function Head(props: {
  form: Registration;
  sanctioned: boolean;
  title: string;
  menu: boolean;
  back?: string;
  years?: boolean;
}) {
  const f = () => props.form;
  return (
    <div class='tm-box-bar tm-reg-head'>
      <span class='tm-reg-who'>
        <strong>{props.title}</strong>
        <Show when={props.sanctioned && f().profile().popId}>
          <span class='muted tm-num'>{f().profile().popId}</span>
        </Show>
      </span>
      <Show
        when={props.menu}
        fallback={
          <button type='button' class='btn btn-ghost tm-small' onClick={() => f().notYou()}>
            {props.back ?? t('Not you?')}
          </button>
        }
      >
        <OptionsMenu name={props.title} buttonLabel={t('More')} closeOnSelect>
          <button type='button' class='tm-menu-item' onClick={() => f().setNaming(true)}>
            {props.years ? t('Change name or year') : t('Change name')}…
          </button>
          <button type='button' class='tm-menu-item' onClick={() => f().someoneElse()}>
            {t('Register someone else')}…
          </button>
          <Show when={f().withdrawable()}>
            <button
              type='button'
              class='tm-menu-item tm-danger'
              onClick={() => {
                f().setLeaving(false);
                f().setWithdrawing(true);
              }}
            >
              {t('Withdraw')}…
            </button>
          </Show>
        </OptionsMenu>
      </Show>
    </div>
  );
}

/** A Player ID the event knows, on its list or with a registration in: its birth year goes on to the registration. */
function Prove(props: { form: Registration }) {
  const f = () => props.form;
  const ready = () => /^\d{4}$/.test(birthYearOf(f().profile().birthDate)) && !f().busy();
  const go = () => {
    if (ready()) {
      void f().prove();
    }
  };
  return (
    <section class='tm-box tm-reg'>
      <Head form={f()} sanctioned={false} title={f().profile().popId} menu={false} back={t('Change ID')} />
      <div class='tm-box-bar tm-reg-stack'>
        <YearField form={f()} onEnter={go} opens />
        <p class='tm-reg-note'>{t('Confirm your birth year to continue.')}</p>
        <button type='button' class='btn btn-primary tm-reg-wide' disabled={!ready()} onClick={go}>
          {t('Continue')}
        </button>
        <ErrorLine message={f().error()} />
      </div>
    </section>
  );
}

/** Players named like the name typed: which one, or nobody, registering the name as typed. */
function Pick(props: { form: Registration }) {
  const f = () => props.form;
  const nameOf = (player: NamedPlayer) => `${player.firstName.trim()} ${player.lastName.trim()}`;
  const only = () => (f().matches().length === 1 ? f().matches()[0] : undefined);
  const question = () => {
    const one = only();
    return one ? t('Did you mean {name}?', { name: nameOf(one) }) : t('Which one are you?');
  };
  return (
    <section class='tm-box tm-reg'>
      <div class='tm-box-bar tm-reg-stack'>
        <p class='tm-reg-note'>{question()}</p>
        <For each={f().matches()}>
          {player => (
            <button type='button' class='btn btn-secondary tm-reg-wide' onClick={() => f().pick(player)}>
              {nameOf(player)}
            </button>
          )}
        </For>
        <button type='button' class='btn btn-ghost' onClick={() => f().pick(null)}>
          {only() ? t('No, register {name}', { name: nameOf(f().profile()) }) : t('None of these')}
        </button>
      </div>
    </section>
  );
}

const SECTION_LABELS: Record<DeckSection, string> = {
  pokemon: msg('Pokémon'),
  trainer: msg('Trainer'),
  energy: msg('Energy')
};

/** The pasted list, with its count by section and anything wrong with it. */
function Paste(props: { form: Registration }) {
  const parsed = () => props.form.parsed();
  const sections = () =>
    (Object.keys(SECTION_LABELS) as DeckSection[]).map(section => ({
      section,
      count: parsed()
        .cards.filter(card => card.section === section)
        .reduce((sum, card) => sum + card.count, 0)
    }));
  return (
    <div class='tm-decklist-body'>
      <textarea
        class='tm-input tm-textarea tm-decklist-input'
        aria-label={t('Decklist')}
        aria-describedby={props.form.deck().trim() ? 'reg-deck-check' : undefined}
        aria-invalid={props.form.deck().trim() && parsed().problems.length > 0 ? 'true' : undefined}
        spellcheck={false}
        autocapitalize='off'
        autocorrect='off'
        placeholder={t('Paste your list from TCG Live')}
        value={props.form.deck()}
        onInput={e => props.form.setDeck(e.currentTarget.value)}
        onKeyDown={e => {
          // Cmd or Ctrl and Enter sends the list, as the button under the box does.
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.currentTarget
              .closest('.tm-reg')
              ?.querySelector<HTMLButtonElement>('.tm-decklist-foot > .btn-primary')
              ?.click();
          }
        }}
      />
      <Show when={props.form.deck().trim()}>
        <div id='reg-deck-check'>
          <p class='tm-deck-counts tm-num'>
            <For each={sections()}>
              {s => (
                <span>
                  {t(SECTION_LABELS[s.section])} <strong>{s.count}</strong>
                </span>
              )}
            </For>
            <span class='tm-grow' />
            <span classList={{ 'tm-problem': parsed().total !== 60 }}>
              {t('{n} / 60 cards', { n: parsed().total })}
            </span>
          </p>
          <Show
            when={parsed().problems.length > 0}
            fallback={<p class='muted tm-deck-ok'>{t('Card count and copy limits check out')}</p>}
          >
            <ul class='tm-problems'>
              <For each={parsed().problems}>{problem => <li>{translateMessage(problem)}</li>}</For>
            </ul>
          </Show>
        </div>
      </Show>
    </div>
  );
}

function ModeOption(props: { form: Registration; value: DeckMode; label: string; detail: string }) {
  return (
    <label class='tm-reg-option' classList={{ 'is-on': props.form.mode() === props.value }}>
      <input
        type='radio'
        name='reg-mode'
        checked={props.form.mode() === props.value}
        onChange={() => props.form.setMode(props.value)}
      />
      <span>
        <strong>{props.label}</strong>
        <span class='muted'>{props.detail}</span>
      </span>
    </label>
  );
}

/** In person or digital, and the paste box for a digital list; nothing at an event that takes no lists. */
function DeckChoice(props: { form: Registration; lists: boolean }) {
  const f = () => props.form;
  return (
    <Show when={props.lists}>
      <div class='tm-box-bar tm-reg-stack'>
        <fieldset class='tm-reg-options'>
          <legend class='tm-label'>{t('Decklist')}</legend>
          <ModeOption form={f()} value='paper' label={t('In person')} detail={t('Hand a paper decklist to staff')} />
          <ModeOption form={f()} value='digital' label={t('Digital')} detail={t('Paste your list from TCG Live')} />
        </fieldset>
        <Show when={f().mode() === 'digital'}>
          <Paste form={f()} />
        </Show>
      </div>
    </Show>
  );
}

/** Register or Save changes (asking first when the list has problems), or why it cannot go yet. */
function Foot(props: { form: Registration; sanctioned: boolean; label: string; children?: JSX.Element }) {
  const f = () => props.form;
  const problems = () => (f().mode() === 'digital' ? f().parsed().problems.length : 0);
  const unchanged = () => f().step() === 'edit' && !f().changed();
  const needs = () => missing(f(), props.sanctioned) ?? (unchanged() && !f().saved() ? t('No changes to send') : null);
  const held = () => f().busy() || f().mode() === null || unchanged() || needs() !== null;
  return (
    <div class='tm-box-bar tm-decklist-foot'>
      <Show
        when={problems() > 0 && !needs()}
        fallback={
          <button type='button' class='btn btn-primary' disabled={held()} onClick={() => void f().save()}>
            {props.label}
          </button>
        }
      >
        <ConfirmAction
          class='btn btn-primary'
          label={props.label}
          question={tn(problems(), 'Submit with {n} problem?', 'Submit with {n} problems?')}
          confirmLabel={props.label}
          disabled={held()}
          onConfirm={() => void f().save()}
        />
      </Show>
      <Show when={needs()}>{text => <span class='muted'>{text()}</span>}</Show>
      {props.children}
      <Show when={!f().full()}>
        <ErrorLine message={f().error()} action={f().idTaken() ? <ContactLink /> : undefined} />
      </Show>
    </div>
  );
}

/** Nobody new can register: what stands in for the fields and the list. */
function Full() {
  return (
    <div class='tm-box-bar tm-reg-stack'>
      <strong>{t('This event is full.')}</strong>
      <p class='tm-reg-note'>{t('A spot opens if someone withdraws.')}</p>
    </div>
  );
}

/** What the head's button says: back to the account's own registration, or to the Player ID typed first. */
function newBack(form: Registration, sanctioned: boolean): string | undefined {
  if (form.other()) {
    return t('Back');
  }
  return sanctioned ? t('Change ID') : undefined;
}

/**
 * A signed-in account registering itself: titled with its name, which is
 * what it registers under, and at a sanctioned event the Player ID and
 * birth year it holds, a field standing in for each it lacks. Someone else?
 * opens blank fields instead: registering as the account is the player's
 * choice here, never taken from a name.
 */
function SelfRegistration(props: { form: Registration; reg: RegistrationProps; user: Me }) {
  const f = () => props.form;
  const sanctioned = () => props.reg.sanctioned;
  const year = () => birthYear(props.user.birthDate ?? '');
  const held = () => {
    const born = year();
    return [props.user.popId && t('Player ID {id}', { id: props.user.popId }), born && t('Born {year}', { year: born })]
      .filter(Boolean)
      .join(' · ');
  };
  return (
    <section class='tm-box tm-reg'>
      <div class='tm-box-bar tm-reg-head'>
        <span class='tm-reg-who tm-reg-lines'>
          <strong>
            {props.user.firstName} {props.user.lastName}
          </strong>
          <Show when={sanctioned() && held()}>
            <span class='muted tm-num'>{held()}</span>
          </Show>
        </span>
        <button type='button' class='btn btn-ghost tm-small' onClick={() => f().elsewhere()}>
          {t('Someone else?')}
        </button>
      </div>
      <Show when={props.reg.note}>{note => <p class='tm-box-bar tm-reg-note'>{note()}</p>}</Show>
      <Show when={!f().full()} fallback={<Full />}>
        <Show when={sanctioned() && !props.user.popId}>
          <div class='tm-box-bar tm-reg-stack'>
            <PopField form={f()} />
          </div>
        </Show>
        <Show when={sanctioned() && !year()}>
          <div class='tm-box-bar tm-reg-stack'>
            <YearField form={f()} season={props.reg.season} />
          </div>
        </Show>
        <Show
          when={!f().young()}
          fallback={
            <Show when={year()}>
              <div class='tm-box-bar tm-reg-stack'>
                <p class='tm-reg-note'>{t('Players under 13 register with staff at the event.')}</p>
              </div>
            </Show>
          }
        >
          <DeckChoice form={f()} lists={props.reg.lists} />
          <Foot form={f()} sanctioned={sanctioned()} label={t('Register')} />
        </Show>
      </Show>
    </section>
  );
}

function NewRegistration(props: { form: Registration; reg: RegistrationProps }) {
  const f = () => props.form;
  return (
    <section class='tm-box tm-reg'>
      <Head
        form={f()}
        sanctioned={props.reg.sanctioned && !f().other()}
        title={t('New registration')}
        menu={false}
        back={newBack(f(), props.reg.sanctioned)}
      />
      <Show when={!f().full()} fallback={<Full />}>
        <div class='tm-box-bar tm-reg-stack'>
          <Show when={props.reg.sanctioned && f().other()}>
            <PopField form={f()} />
          </Show>
          <NameFields form={f()} />
          <Show when={props.reg.sanctioned}>
            <YearField form={f()} season={props.reg.season} />
          </Show>
        </div>
        <Show when={!f().young()}>
          <DeckChoice form={f()} lists={props.reg.lists} />
          <Foot form={f()} sanctioned={props.reg.sanctioned} label={t('Register')} />
        </Show>
      </Show>
    </section>
  );
}

function EditRegistration(props: { form: Registration; reg: RegistrationProps }) {
  const f = () => props.form;
  const name = () => `${f().profile().firstName} ${f().profile().lastName}`;
  return (
    <section class='tm-box tm-reg'>
      <Head form={f()} sanctioned={props.reg.sanctioned} title={name()} menu years={props.reg.years} />
      <Show when={f().unheld()}>
        <p class='tm-box-bar tm-reg-note'>
          {t(
            'You’re already registered. If your list was sent from another device, change it there or ask staff to reset it.'
          )}
        </p>
      </Show>
      <Show when={f().withdrawing()}>
        <div class='tm-box-bar tm-row-actions tm-confirm' role='group' aria-label={t('Withdraw')}>
          <span>{t('Withdraw from this event?')}</span>
          <button
            type='button'
            class='btn btn-secondary tm-small tm-danger'
            disabled={f().busy()}
            onClick={() => void f().withdraw()}
          >
            {t('Withdraw')}
          </button>
          <button
            type='button'
            class='btn btn-ghost tm-small'
            disabled={f().busy()}
            onClick={() => f().setWithdrawing(false)}
          >
            {t('Keep my spot')}
          </button>
        </div>
      </Show>
      <Show when={f().leaving()}>
        <div class='tm-box-bar tm-row-actions tm-confirm' role='group' aria-label={t('Register someone else')}>
          <span>{t('You won’t be able to change {name}’s registration from this device.', { name: name() })}</span>
          <button type='button' class='btn btn-secondary tm-small' onClick={() => f().notYou(true)}>
            {t('Register someone else')}
          </button>
          <button type='button' class='btn btn-ghost tm-small' onClick={() => f().setLeaving(false)}>
            {t('Cancel')}
          </button>
        </div>
      </Show>
      <Show when={f().naming()}>
        <div class='tm-box-bar tm-reg-stack'>
          <NameFields form={f()} />
          <Show when={props.reg.years}>
            <YearField form={f()} season={props.reg.season} opens />
          </Show>
        </div>
      </Show>
      {/* Staff may have registered a player under 13, whose list the server refuses (see shared/accounts/age.ts). */}
      <Show
        when={!f().young()}
        fallback={
          <div class='tm-box-bar tm-reg-stack'>
            <p class='tm-reg-note'>{t('Players under 13 register with staff at the event.')}</p>
            <ErrorLine message={f().error()} />
          </div>
        }
      >
        <DeckChoice form={f()} lists={props.reg.lists} />
      </Show>
      <Show when={f().saved() === 'new'}>
        <div class='tm-box-bar tm-reg-stack'>
          {/* Heard from the form's one status line (see announcement), so not read twice. */}
          <strong class='tm-reg-done' aria-hidden='true'>
            {t('You’re registered.')}
          </strong>
        </div>
      </Show>
      <Show when={!f().young()}>
        <Foot form={f()} sanctioned={props.reg.sanctioned} label={t('Save changes')}>
          <Show when={f().saved() === 'edit'}>
            <span class='tm-reg-done' aria-hidden='true'>
              {t('Changes saved.')}
            </span>
          </Show>
          <Show when={f().offerSave() || f().accountSaved()}>
            <span class='tm-grow' />
            <Show when={!f().accountSaved()} fallback={<span class='muted'>{t('Saved')}</span>}>
              <button
                type='button'
                class='btn btn-ghost tm-small'
                disabled={f().busy()}
                onClick={() => void f().saveToAccount()}
              >
                {t('Save ID to my profile')}
              </button>
            </Show>
          </Show>
        </Foot>
      </Show>
    </section>
  );
}

function Withdrawn(props: { form: Registration; closes: string | null }) {
  return (
    <section class='tm-box tm-reg'>
      <div class='tm-box-bar tm-reg-stack'>
        <strong aria-hidden='true'>{t('You’ve withdrawn.')}</strong>
        <Show when={props.closes}>
          {closes => <p class='tm-reg-note'>{t('You can register again until {start}.', { start: closes() })}</p>}
        </Show>
        <button type='button' class='btn btn-secondary tm-reg-wide' onClick={() => props.form.notYou()}>
          {t('Done')}
        </button>
      </div>
    </section>
  );
}

/** What a screen reader hears once a step lands: one region, there from the start, so it is heard every time. */
function announcement(form: Registration): string {
  if (form.step() === 'withdrawn') {
    return t('You’ve withdrawn.');
  }
  const saved = form.saved();
  if (saved === 'edit') {
    return t('Changes saved.');
  }
  return saved ? t('You’re registered.') : '';
}

export function RegistrationForm(props: RegistrationProps) {
  const form = createRegistration(props);
  let root: HTMLDivElement | undefined;
  // Each step replaces the one whose button was pressed: focus goes to the new step, not to the page.
  createEffect(on(form.step, () => root?.focus({ preventScroll: true }), { defer: true }));
  return (
    <div ref={root} class='tm-reg-steps' tabIndex={-1}>
      <p class='sr-only' role='status'>
        {announcement(form)}
      </p>
      <Switch>
        <Match when={form.self()}>{user => <SelfRegistration form={form} reg={props} user={user()} />}</Match>
        <Match when={form.step() === 'lookup'}>
          <Lookup form={form} sanctioned={props.sanctioned} note={props.note} />
        </Match>
        <Match when={form.step() === 'prove'}>
          <Prove form={form} />
        </Match>
        <Match when={form.step() === 'pick'}>
          <Pick form={form} />
        </Match>
        <Match when={form.step() === 'new'}>
          <NewRegistration form={form} reg={props} />
        </Match>
        <Match when={form.step() === 'edit'}>
          <EditRegistration form={form} reg={props} />
        </Match>
        <Match when={form.step() === 'withdrawn'}>
          <Withdrawn form={form} closes={props.closes} />
        </Match>
      </Switch>
    </div>
  );
}
