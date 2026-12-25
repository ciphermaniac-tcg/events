import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { HistoryEntry, OrganizerActivity } from '../../shared/accounts/types';
import type { Command } from '../../shared/tournament/commands';
import { emptyTournament } from '../../shared/tournament/create';
import type { Tournament } from '../../shared/tournament/types';
import {
  assignKeys,
  DEFAULT_SETTINGS,
  publicTournament,
  type PublishedView,
  type TournamentSettings
} from '../../shared/tournament/view';
import { candidatesOf, rowFor } from '../../src/lib/tournament/currentEvent';
import { commandRunner, freshContext } from '../__utils__/commands';

const run = commandRunner(freshContext(3, '12/16/2026 10:00:00'));
const NOW = new Date(2026, 11, 16, 17, 0);

const NAMES = ['Ash Ketchum', 'Misty Waterflower', 'Brock Harrison', 'Gary Oak'];
const adds = NAMES.map(name => {
  const [firstName = '', lastName = ''] = name.split(' ');
  return { type: 'addPlayer', player: { firstName, lastName } } as Command;
});
const BEFORE = run(emptyTournament({ name: 'Friday League' }), ...adds);
const PAIRED = run(BEFORE, { type: 'pairRound', pod: 'masters' });

function view(t: Tournament, settings: Partial<TournamentSettings> = {}): PublishedView {
  return {
    code: 'FRI001',
    mode: 'swiss',
    version: 1,
    updatedAt: 0,
    tournament: publicTournament(t, assignKeys(t, {})),
    pending: [],
    reports: [],
    divisions: {},
    decks: {},
    settings: { ...DEFAULT_SETTINGS, ...settings }
  };
}

const firstKey = (v: PublishedView) => v.tournament.players[0]?.id ?? '';

describe('the event someone is at now', () => {
  it('leads a player back to their table and opponent while players report', () => {
    const live = view(PAIRED, { playerReporting: true });
    const row = rowFor({ code: 'FRI001', key: firstKey(live) }, live, NOW);
    assert.equal(row?.href, '/t/FRI001');
    assert.match(row?.title ?? '', /^Table \d+ vs \S+/);
    assert.equal(row?.detail, 'Friday League · Round 1');
  });

  it('tells no one dropped before round 1 when to check in', () => {
    const today = { startsAt: '2026-12-16T18:00', playerReporting: true };
    const before = view(BEFORE, today);
    const key = firstKey(before);
    assert.equal(rowFor({ code: 'FRI001', key }, before, NOW)?.title, 'Registered');
    const [first, ...rest] = before.tournament.players;
    const players = [{ ...first!, droppedAfter: 0 }, ...rest];
    const dropped = { ...before, tournament: { ...before.tournament, players } };
    assert.equal(rowFor({ code: 'FRI001', key }, dropped, NOW), null);
  });

  it('says nothing to a player where the organizer takes the results, or once the event has gone quiet', () => {
    const key = firstKey(view(PAIRED));
    assert.equal(rowFor({ code: 'FRI001', key }, view(PAIRED), NOW), null);
    assert.equal(rowFor({ code: 'FRI001', key }, view(PAIRED, { playerReporting: true, idle: true }), NOW), null);
    assert.equal(rowFor({ code: 'FRI001', key }, view(PAIRED, { playerReporting: true, finished: true }), NOW), null);
  });

  it('leads whoever runs it to the console with the tables still playing, or its start on the day', () => {
    assert.deepEqual(rowFor({ code: 'FRI001', key: null }, view(PAIRED), NOW), {
      href: '/host/FRI001',
      title: '2 tables playing',
      detail: 'Friday League · Round 1'
    });
    const today = rowFor({ code: 'FRI001', key: null }, view(BEFORE, { startsAt: '2026-12-16T18:30' }), NOW);
    assert.equal(today?.href, '/host/FRI001');
    assert.equal(today?.detail, 'Friday League · 4 players');
    // The organizer's wall clock, whatever zone the reader is in.
    assert.match(today?.title ?? '', /^Round 1 at 6:30\sPM$/);
    assert.equal(rowFor({ code: 'FRI001', key: null }, view(BEFORE, { startsAt: '2026-12-17T18:30' }), NOW), null);
  });

  it('tells a player before round 1 when check-in is, on the event’s wall clock', () => {
    const today = view(BEFORE, { startsAt: '2026-12-16T18:30', checkInAt: '2026-12-16T18:00', playerReporting: true });
    assert.match(rowFor({ code: 'FRI001', key: firstKey(today) }, today, NOW)?.title ?? '', /^Check-in 6:00\sPM$/);
  });

  it('looks at events being run before events being played, and today’s after those under way', () => {
    const entry = (code: string, status: HistoryEntry['status'], startsAt = ''): HistoryEntry => ({
      code,
      key: '1',
      name: code,
      startDate: '',
      startsAt,
      format: 'Standard',
      mode: 'swiss',
      status,
      version: 1
    });
    const ran = (code: string, status: OrganizerActivity['status'], startsAt = ''): OrganizerActivity => ({
      code,
      name: code,
      startDate: '',
      startsAt,
      format: 'Standard',
      status,
      role: 'organized',
      store: null
    });
    const found = candidatesOf(
      {
        entries: [entry('PLAYED', 'finished'), entry('SOONP', 'upcoming', '2026-12-16T18:00'), entry('LIVEP', 'live')],
        activity: [
          ran('LATER', 'upcoming', '2026-12-20T18:00'),
          ran('SOONR', 'upcoming', '2026-12-16T18:00'),
          ran('LIVER', 'live')
        ]
      },
      '2026-12-16'
    );
    assert.deepEqual(
      found.map(c => c.code),
      ['LIVER', 'LIVEP', 'SOONR', 'SOONP']
    );
    assert.equal(found[0]?.key, null);
  });
});
