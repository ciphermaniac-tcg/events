import { percentLabel, type Standing } from '../../../shared/tournament/standings';
import { ordinal } from '../../lib/format';
import { t } from '../../lib/i18n';

/** What put the last player in above the first one out: points, then OWP, then OOWP. */
export function cutSplit(rows: readonly Standing[], cut: number): string | null {
  const inside = rows[cut - 1];
  const outside = rows[cut];
  if (!inside || !outside) {
    return null;
  }
  const places = { inside: ordinal(cut), outside: ordinal(cut + 1) };
  if (inside.points !== outside.points) {
    return t('{inside} and {outside} split on points: {a} / {b}', { ...places, a: inside.points, b: outside.points });
  }
  if (inside.owp !== outside.owp) {
    const rates = { a: percentLabel(inside.owp), b: percentLabel(outside.owp) };
    return t('{inside} and {outside} split on OWP: {a} / {b}', { ...places, ...rates });
  }
  const rates = { a: percentLabel(inside.oowp), b: percentLabel(outside.oowp) };
  return t('{inside} and {outside} split on OOWP: {a} / {b}', { ...places, ...rates });
}
