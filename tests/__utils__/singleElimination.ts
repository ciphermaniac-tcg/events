import { emptyTournament } from '../../shared/tournament/create.ts';
import type { Match, Round, Tournament } from '../../shared/tournament/types.ts';

/**
 * A single-elimination event as TOM writes it (root type 1, one mixed pod):
 * `players` IDs registered, and each round's pairs, the first player winning
 * each; a pair with no second player is a bye at table 0.
 */
export function singleElimination(players: number, rounds: [string, string | null][][]): Tournament {
  const ids = Array.from({ length: players }, (_, i) => String(1000001 + i));
  const round = (pairs: [string, string | null][], i: number): Round => ({
    number: i + 1,
    kind: 'elimination',
    status: 'finished',
    timeLeft: 0,
    pairTime: '',
    startTime: '',
    clockStartedAt: null,
    matches: pairs.map(([p1, p2], table): Match => ({
      table: p2 ? table + 1 - Number(pairs.some(([, b]) => !b)) : 0,
      p1,
      p2,
      outcome: p2 ? 'p1' : 'bye',
      timestamp: ''
    }))
  });
  return {
    ...emptyTournament({ name: 'Single' }),
    players: ids.map(id => ({
      id,
      firstName: 'Fake',
      lastName: id,
      birthDate: '02/27/1990',
      droppedAfter: null,
      created: '',
      modified: ''
    })),
    pods: [
      {
        category: 'mixed',
        playerIds: ids,
        cut: 0,
        playoff3rd4th: false,
        startingTable: 1,
        divisionCuts: {},
        rounds: rounds.map(round)
      }
    ],
    passthrough: {
      rootAttrs: [
        ['type', '1'],
        ['stage', '4'],
        ['version', '1.86'],
        ['gametype', 'TRADING_CARD_GAME'],
        ['mode', 'CUSTOM']
      ],
      extraData: [],
      timeElapsed: '0',
      playerExtras: {},
      podExtras: {},
      roundCodes: {},
      finalsOptions: ''
    }
  };
}

/** Four players: round 1 is 1 v 4 and 3 v 2, then the final, 1 v 3; 1 wins it. */
export const FOUR_PLAYER_ROUNDS: [string, string | null][][] = [
  [
    ['1000001', '1000004'],
    ['1000003', '1000002']
  ],
  [['1000001', '1000003']]
];
