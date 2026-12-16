/**
 * Getting each save of TOM's onto the site, once and in order.
 *
 * Every copy sent names the copy it follows on from, and the site refuses one
 * that follows on from a copy it no longer holds. A venue's Wi-Fi can lose the
 * answer to a copy that did land, and a second tab on the same file can send a
 * save first, so a refusal is checked: where the site holds what this page had
 * or sent, or nothing the file would lose, the file follows on from that. What
 * was sent is never sent again in the file's place, as TOM may have gone back
 * on it since.
 */

import { revisionOf } from '../../../shared/tournament/revision';
import { withoutClocks } from '../../../shared/tournament/tomClock';
import type { Player, Tournament } from '../../../shared/tournament/types';
import { ApiError, fetchManage, type Manage, syncTournament } from './api';

/** How long before a copy the site turned down is sent again unchanged. */
const REFUSED_MS = 30_000;

/**
 * What a copy says besides the time: TOM's timer runs on in every file it
 * saves, and the site keeps its own (see tomClock.ts). Fields are put in
 * order, since the site's copy of a file has them in another.
 */
export function content(tournament: Tournament): string {
  return JSON.stringify(withoutClocks(tournament), (key, value: unknown) => {
    if (key === 'timeElapsed' || key === 'timeLeft') {
      return undefined;
    }
    return value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
      : value;
  });
}

/** Whether the site turned a copy down for following on from one it no longer holds. */
export const isConflict = (why: unknown) => why instanceof ApiError && why.status === 409;

/** Whether `file` is another event's, by the sanction IDs when both have one. */
export function othersEvent(file: Tournament, site: Tournament): boolean {
  const [mine, theirs] = [file.info.sanctionId, site.info.sanctionId];
  return mine !== '' && theirs !== '' && mine !== theirs;
}

/** Every match by pod, round, table and players, with its result. */
const matchesOf = (t: Tournament) =>
  t.pods.flatMap(pod =>
    pod.rounds.flatMap(round =>
      round.matches.map(m => [`${pod.category}|${round.number}|${m.table}|${m.p1}|${m.p2}`, m.outcome] as const)
    )
  );

/** Whether `file` is the same event as `site` with every player, drop and match it has, and the results they have there. */
export function keepsAll(file: Tournament, site: Tournament): boolean {
  const matches = new Map(matchesOf(file));
  const keepsPlayer = (p: Player) => {
    const now = players.get(p.id);
    return (
      now && (p.droppedAfter === null || (now.droppedAfter === p.droppedAfter && now.disqualified === p.disqualified))
    );
  };
  const players = new Map(file.players.map(player => [player.id, player]));
  return (
    file.info.sanctionId === site.info.sanctionId &&
    site.players.every(keepsPlayer) &&
    matchesOf(site).every(
      ([key, outcome]) => matches.has(key) && (outcome === 'pending' || matches.get(key) === outcome)
    )
  );
}

type Moved = (() => Promise<unknown>) | null;

interface Delivery {
  /** Starts over from the console's copy: the next save goes up whatever it holds, and one on its way goes no further. */
  restart: () => void;
  /** Lets a copy the site turned down go again at once. */
  retry: () => void;
  /**
   * Sends the event if it says anything new. `moved` tells whether the linked file has been saved since it was read, when
   * the next look sends that save instead; without it the organizer chose the file, which goes whatever it says.
   */
  send: (parsed: Tournament, moved: Moved) => Promise<void>;
}

/** `onSynced` takes the console's new copy of the event. */
export function createDelivery(manage: () => Manage, onSynced: (answer: Manage) => Promise<unknown>): Delivery {
  /** The revision the next copy follows on from: the console's copy as the first one went, then what each sync left. */
  let base: string | null = null;
  /** What the copies this page has had or sent since its last sync say; the site may hold any of them. */
  let ours = new Set<string>();
  /** What the last copy sent says, once the site has answered that it holds it. */
  let taken: string | null = null;
  let refused = { text: '', why: null as unknown, until: 0 };
  /** Grows as the link starts over, so a copy on its way then changes nothing here. */
  let turn = 0;

  async function put(tournament: Tournament, text: string, manual: boolean, from: string | null) {
    const mine = turn;
    if (base === null) {
      const held = manage().tournament;
      const revision = await revisionOf(held);
      if (turn !== mine) {
        return;
      }
      base = revision;
      ours.add(content(held));
    }
    taken = null;
    ours.add(text);
    const answer = await syncTournament(manage().code, tournament, from ?? base, manual);
    if (turn === mine) {
      base = answer.revision;
      taken = text;
      ours = new Set([text]);
    }
    await onSynced(answer);
  }

  /**
   * The revision of what the site holds instead, when this copy may follow on from it: one this page had or sent, or
   * one it keeps all of, as when another tab sent a save this page missed. It stands for this copy only, so a file saved
   * again meanwhile is checked for itself. Where the site already has what this copy says, that is taken and shown.
   */
  async function followsOn(
    tournament: Tournament,
    text: string,
    moved: Moved,
    from: string | null
  ): Promise<string | null> {
    const mine = turn;
    const now = await fetchManage(manage().code);
    const held = now && content(now.tournament);
    if (!held || !(ours.has(held) || keepsAll(tournament, now.tournament))) {
      return null;
    }
    const revision = await revisionOf(now.tournament);
    // Refused although it did follow on from this copy: the same again would fare no better.
    if (revision === (from ?? base) || (await moved?.()) || turn !== mine) {
      return null;
    }
    if (held === text && moved) {
      base = revision;
      taken = text;
      ours = new Set([text]);
      await onSynced(now);
    }
    return revision;
  }

  /** Tries again after a refusal it may follow on from, and once more, as another tab may land a save meanwhile. */
  async function deliver(tournament: Tournament, text: string, moved: Moved) {
    const mine = turn;
    let from: string | null = null;
    for (let tries = 2; ; tries -= 1) {
      try {
        return await put(tournament, text, !moved, from);
      } catch (why) {
        from = tries > 0 && isConflict(why) && turn === mine ? await followsOn(tournament, text, moved, from) : null;
        if (!from) {
          throw why;
        }
        if (text === taken || turn !== mine) {
          return;
        }
      }
    }
  }

  return {
    restart: () => {
      turn += 1;
      base = null;
      ours = new Set();
      taken = null;
    },
    retry: () => (refused.until = 0),
    send: async (parsed, moved) => {
      const text = content(parsed);
      if (moved && text === refused.text && Date.now() < refused.until) {
        throw refused.why;
      }
      if (!moved || text !== taken) {
        try {
          await deliver(parsed, text, moved);
        } catch (why) {
          // A conflict is settled or pauses the link, and holds back no later save.
          if (why instanceof ApiError && why.status >= 400 && why.status < 500 && !isConflict(why)) {
            refused = { text, why, until: Date.now() + REFUSED_MS };
          }
          throw why;
        }
      }
    }
  };
}
