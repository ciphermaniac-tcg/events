/**
 * Staff naming the archetype a player is on from the Players tab: the event format's archetypes (see deckOptions), a name typed in
 * where the list has none, and Clear once one is set.
 */

import { SETTINGS_LIMITS } from '../../../shared/tournament/view';
import { type Manage, setDeck } from '../../lib/tournament/api';
import { createChoice } from './choice';
import { DeckCombo } from '../live/LiveDeck';
import type { ReportedDeck } from '../live/reportedDeck';
import { t } from '../../lib/i18n';
import type { ManageState } from './manageState';

export function DeckPicker(props: {
  state: ManageState;
  manage: Manage;
  playerId: string;
  decks: readonly ReportedDeck[];
}) {
  // One refused goes back, and the console says why.
  const { put, choose } = createChoice((archetype: string | null) => {
    const { state, playerId } = props;
    const { code } = props.manage;
    return state.run(() => setDeck(code, playerId, archetype));
  });
  const label = () => (put() === undefined ? props.manage.decks[props.playerId] : put());
  // The list's own entry, so the box draws its sprites and marks its row.
  const selected = () => {
    const current = label();
    return current ? (props.decks.find(deck => deck.label === current) ?? { label: current }) : undefined;
  };
  // live-deck-picker: the shared sprite treatment for the list and field (components.css).
  return (
    <span class='tm-deck-pick live-deck-picker'>
      <DeckCombo
        decks={props.decks}
        selected={selected()}
        placeholder={t('Deck')}
        custom={SETTINGS_LIMITS.archetype}
        onPick={deck => void choose(deck.label)}
      />
      {/* Kept, hidden, in a row without a deck: its slot is as wide as the word in every language. */}
      <button type='button' class='btn btn-ghost tm-small' disabled={!label()} onClick={() => void choose(null)}>
        {t('Clear')}
      </button>
    </span>
  );
}
