/**
 * What tells a pairing asked for twice, as when its answer was lost, from one
 * asked for the next round: the functions answer a repeat with the event as it
 * is, and the console says nothing failed.
 */

import { hasStarted, latestRound } from './rounds.js';
import type { PodCategory, Tournament } from './types.js';

/**
 * Whether the pod has been paired since round `after`, 0 before the first.
 * Pairing round 1 starts every pod, and may split the one it was asked from (see podding.ts).
 */
export function pairedSince(tournament: Tournament, category: PodCategory, after: number): boolean {
  const pod = tournament.pods.find(p => p.category === category);
  return pod ? (latestRound(pod)?.number ?? 0) > after : after === 0 && hasStarted(tournament);
}
