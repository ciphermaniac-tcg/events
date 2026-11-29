/**
 * A pod's standings, one box per division when the pod plays several
 * together: place, player (sprites, and the deck under the name), record and
 * points. Staff, who seed a cut from them, also get OWP and OOWP
 * (`tiebreakers`); players read those in a player's sheet.
 *
 * A line marks the top cut. For staff it says what split the last player in
 * from the first one out, since that is the question at the cut. Once the
 * top cut is under way, the console can hold back the cut players' decks
 * (`hideCutDecks`) until the event ends, unless the event shows archetypes
 * to everyone; one note says so rather than every row.
 */

import { createMemo, Index, type JSX, Show } from 'solid-js';
import { percentLabel, recordLabel, type Standing } from '../../../shared/tournament/standings';
import type { Division, Pod, Tournament } from '../../../shared/tournament/types';
import type { PendingResult } from '../../../shared/tournament/view';
import { divisionHeading, podLabel, podStandings } from '../../lib/tournament/present';
import { cutSplit } from '../../lib/tournament/staff';
import { DeckIcons } from './DeckIcons';
import { Tiebreaker } from './Tiebreaker';
import { Icon } from '@ciphermaniac/design/components/Icon';
import { t, tc } from '../../lib/i18n';

interface TableProps {
  tournament: Tournament;
  /** Results entered on the site, which a single-elimination table counts as TOM will have them. */
  pending?: readonly PendingResult[];
  pod: Pod;
  names: Map<string, string>;
  decks: Record<string, string>;
  divisionOf: (id: string) => Division;
  me?: string | null;
  query?: string;
  onPlayer?: (id: string) => void;
  /** The players whose name opens a pasted list, marked beside it. */
  listed?: ReadonlySet<string>;
  /** Show OWP and OOWP as columns, and what split the cut. */
  tiebreakers?: boolean;
  /** Hold back the decks of the players in a cut already under way. */
  hideCutDecks?: boolean;
  /**
   * The public page's division switch and search: in the box's bar when there
   * is one box, or in a bar of its own above them all when there are several,
   * since it narrows every one of them.
   */
  bar?: JSX.Element;
  /** A muted line at the foot of each box. */
  note?: string | undefined;
  /** What an empty search says instead, when it finds the name in another division. */
  miss?: JSX.Element | null;
}

export function StandingsTable(props: TableProps) {
  const groups = createMemo(() => podStandings(props.tournament, props.pod, props.divisionOf, props.pending));
  const hasDecks = createMemo(() => Object.keys(props.decks).length > 0);
  const matches = (id: string) =>
    !props.query?.trim() || (props.names.get(id) ?? '').toLowerCase().includes(props.query.trim().toLowerCase());
  const several = () => groups().length > 1;
  // Said once, in the first box, when the search finds nobody in any division.
  const nobody = () => !groups().some(group => group.rows.some(row => matches(row.playerId)));
  return (
    <>
      <Show when={several() && props.bar}>
        <div class='tm-standings-bar'>{props.bar}</div>
      </Show>
      {/* By position, not by row: a result re-ranks the table by rewriting its cells, and the
          boxes, the search in their bar and the scroll all stay where they were. */}
      <Index each={groups()}>
        {(group, index) => {
          // Each division its own: the cut it plays to, and whether it has started (see podStandings).
          const cut = () => group().cut;
          const cutStarted = () => group().cutStarted;
          const hidden = (row: Standing) => Boolean(props.hideCutDecks) && cutStarted() && row.place <= cut();
          const split = () => (props.tiebreakers && !cutStarted() ? cutSplit(group().rows, cut()) : null);
          // A single-elimination table: how far each player went, with no Swiss columns (see podStandings).
          const finish = () => group().finish;
          const swiss = () => !finish();
          const tiebreakers = () => props.tiebreakers && swiss();
          return (
            <section class='tm-standings' classList={{ 'has-decks': hasDecks() }}>
              <Show when={group().division}>
                <h2 class='tm-subhead'>{divisionHeading(group().division)}</h2>
              </Show>
              <div class='tm-box'>
                <Show when={index === 0 && !several() && props.bar}>
                  <div class='tm-box-bar'>{props.bar}</div>
                </Show>
                <Show when={props.hideCutDecks && cutStarted() && cut() > 0}>
                  <div class='tm-box-bar'>
                    <span class='muted'>{t('Top {n} decks hidden until the event ends', { n: cut() })}</span>
                  </div>
                </Show>
                <div class='table-wrap'>
                  <table class='data'>
                    <caption class='sr-only'>
                      {t('{division} standings', {
                        division: group().division ? divisionHeading(group().division) : podLabel(props.pod)
                      })}
                    </caption>
                    <thead>
                      <tr>
                        <Show
                          when={finish()}
                          fallback={
                            <th scope='col' class='num tm-table-col'>
                              #
                            </th>
                          }
                        >
                          <th scope='col' class='tm-share-col'>
                            {tc('standings', 'Finish')}
                          </th>
                        </Show>
                        <th scope='col'>{t('Player')}</th>
                        <Show when={swiss()}>
                          <th scope='col' class='num'>
                            {t('Record')}
                          </th>
                          <th scope='col' class='num'>
                            {t('Pts')}
                          </th>
                        </Show>
                        <Show when={tiebreakers()}>
                          <th scope='col' class='num tm-wide-col'>
                            <Tiebreaker name='OWP' />
                          </th>
                          <th scope='col' class='num tm-wide-col'>
                            <Tiebreaker name='OOWP' />
                          </th>
                        </Show>
                      </tr>
                    </thead>
                    <tbody>
                      <Show when={index === 0 && nobody()}>
                        <tr class='tm-empty-row'>
                          <td class='muted-cell' colSpan={swiss() ? 4 : 2}>
                            {props.miss ?? t('No players match.')}
                          </td>
                          <Show when={tiebreakers()}>
                            <td class='tm-wide-col' colSpan={2} />
                          </Show>
                        </tr>
                      </Show>
                      <Index each={group().rows.filter(row => matches(row.playerId))}>
                        {row => (
                          <>
                            <tr classList={{ 'is-me': row().playerId === props.me, 'is-in': row().place <= cut() }}>
                              <Show when={finish()} fallback={<td class='num tm-table-col tm-place'>{row().place}</td>}>
                                {finish => <td>{finish().get(row().playerId)}</td>}
                              </Show>
                              <td>
                                <button
                                  type='button'
                                  class='tm-seat-link'
                                  onClick={() => props.onPlayer?.(row().playerId)}
                                >
                                  <DeckIcons label={hidden(row()) ? undefined : props.decks[row().playerId]} />
                                  <span class='tm-who'>
                                    <span class='tm-who-name'>
                                      <span class='tm-name'>{props.names.get(row().playerId) ?? row().playerId}</span>
                                      <Show when={row().playerId === props.me}>
                                        <span class='tm-flag is-you'>{t('You')}</span>
                                      </Show>
                                      <Show when={props.listed?.has(row().playerId)}>
                                        <span class='tm-list-mark'>
                                          <Icon name='list' label={t('Decklist')} />
                                        </span>
                                      </Show>
                                      {/* Beside the name while it fits, and under it when it does not. */}
                                      <Show when={row().dropped}>
                                        <span class='tm-flag'>{t('Dropped')}</span>
                                      </Show>
                                    </span>
                                    <Show when={hasDecks() && !hidden(row())}>
                                      <span class='tm-who-sub'>{props.decks[row().playerId] ?? t('No deck')}</span>
                                    </Show>
                                  </span>
                                </button>
                              </td>
                              <Show when={swiss()}>
                                <td class='num'>{recordLabel(row().record)}</td>
                                <td class='num tm-points'>{row().points}</td>
                              </Show>
                              <Show when={tiebreakers()}>
                                <td class='num muted-cell tm-wide-col'>{percentLabel(row().owp)}</td>
                                <td class='num muted-cell tm-wide-col'>{percentLabel(row().oowp)}</td>
                              </Show>
                            </tr>
                            <Show when={row().place === cut() && group().rows.length > cut() && !props.query?.trim()}>
                              <tr class='tm-cut-line'>
                                {/* The tiebreakers' two columns get a cell of their own, hidden with them on a
                                    phone: spanned by this one, they kept their width in a fixed table and
                                    squeezed the names to nothing. */}
                                <td colSpan={4}>
                                  <span class='tm-cut-top'>{t('Top {n}', { n: cut() })}</span>
                                  <Show when={split()}>{text => <span class='muted'>{text()}</span>}</Show>
                                </td>
                                <Show when={props.tiebreakers}>
                                  <td class='tm-wide-col' colSpan={2} />
                                </Show>
                              </tr>
                            </Show>
                          </>
                        )}
                      </Index>
                    </tbody>
                  </table>
                </div>
                <Show when={props.note}>
                  <p class='tm-box-bar tm-box-note muted'>{props.note}</p>
                </Show>
              </div>
            </section>
          );
        }}
      </Index>
    </>
  );
}
