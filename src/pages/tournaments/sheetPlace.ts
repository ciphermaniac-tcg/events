/**
 * The place the public player sheet heads with, kept with the sheet rather
 * than in the code every page loads.
 */

import type { PublishedView } from '../../../shared/tournament/view';
import { ordinal } from '../../lib/format';
import { t } from '../../lib/i18n';
import { playerResult } from '../../lib/tournament/history';

/**
 * The place a player's sheet heads with, as History gives it: their Finish at a single-elimination event (their
 * division alone for one never seated), else
 * their place, in `division` where the page names one; before their first round, their division and Registered.
 */
export function sheetPlace(view: PublishedView, key: string, division: string): string {
  const result = playerResult(view, key);
  if (result && result.finish !== null) {
    return result.finish || division;
  }
  if (result?.place) {
    return division ? t('{place} in {division}', { place: ordinal(result.place), division }) : ordinal(result.place);
  }
  return [division, t('Registered')].filter(Boolean).join(' · ');
}
