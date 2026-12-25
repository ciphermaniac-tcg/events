import type { LeagueFound, Listing } from '../accounts/types';

export const LEAGUES_ROOT = 'events/leagues/v1';

/** Which listing a shard comes from. */
export type LeagueSource = 'sanctioned' | 'locals';
export const LEAGUE_SOURCES: readonly LeagueSource[] = ['sanctioned', 'locals'];

export interface LeagueEntry extends Omit<LeagueFound, 'leagueId'> {
  /** Soonest first. */
  listings: Listing[];
}

export interface LeagueShard {
  version: 1;
  leagues: Record<string, LeagueEntry>;
}

/** The shard a league's entry lives in: the last two digits of its ID. */
export const leagueShardOf = (leagueId: string): string => leagueId.slice(-2).padStart(2, '0');

export const leagueShardPath = (source: LeagueSource, shard: string): string =>
  `${LEAGUES_ROOT}/${source}/${shard}.json`;
