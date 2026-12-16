/**
 * Which copy of a TOM event the site holds, as a short fingerprint of the
 * stored document. The browser following the .tdf sends the revision its last
 * sync left, and the server takes the file only if that is still what it
 * holds: a second browser with an older copy of the file cannot overwrite
 * rounds the first one synced. The console computes the same value from the
 * document it loaded, since JSON read back and written again is unchanged.
 *
 * Round clocks are left out: the site runs them, not TOM (see tomClock.ts), so
 * starting one changes nothing a file sync is checked against.
 */

import { withoutClocks } from './tomClock.js';
import { REPORTABLE_OUTCOMES, type Tournament } from './types.js';

export async function revisionOf(tournament: Tournament): Promise<string> {
  const text = JSON.stringify(withoutClocks(tournament));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest).slice(0, 12)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

/** The number of the last round each pod has paired, by category. */
const roundsByPod = (t: Tournament) => new Map(t.pods.map(pod => [pod.category, pod.rounds.at(-1)?.number ?? 0]));

/**
 * Every result entered for a round, keyed by pod, round and table. A bye, an
 * assigned bye and a late entrant's forced loss are not results anyone
 * entered: pairing sets them, and TOM takes them back when it pairs a round
 * again, as it does for a player entered late while the round is paired.
 */
const results = (t: Tournament, exact: boolean) =>
  t.pods.flatMap(pod =>
    pod.rounds.flatMap(round =>
      round.matches
        .filter(m => REPORTABLE_OUTCOMES.includes(m.outcome))
        .map(m => `${pod.category}|${round.number}|${m.table}${exact ? `|${m.p1}|${m.p2}|${m.outcome}` : ''}`)
    )
  );

/**
 * Whether `file` is an older copy than `site`: it lacks a round or a result
 * the site's copy has. Told by what the copies hold rather than when they
 * were saved, since the file's time is the clock of the computer it is on.
 * Only a file that clock puts before the site's copy (`earlier`) is also held
 * to the site's results as they stand: a later one may have TOM's corrections.
 */
export function olderThan(file: Tournament, site: Tournament, earlier = false): boolean {
  const recorded = new Set(results(file, earlier));
  const rounds = roundsByPod(file);
  return (
    results(site, earlier).some(key => !recorded.has(key)) ||
    [...roundsByPod(site)].some(([category, last]) => (rounds.get(category) ?? 0) < last)
  );
}
