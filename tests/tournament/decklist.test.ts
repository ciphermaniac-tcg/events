/**
 * Pasted decklists: PTCGL's export reads section by section, bare lists read
 * too, and a list that breaks the size or copy rules says how.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { isBasicEnergy, parseDecklist } from '../../shared/tournament/decklist.ts';
import { setTranslations, translateMessage } from '../../src/lib/i18n/translate.ts';
import de from '../../src/locales/de.json' with { type: 'json' };
import es from '../../src/locales/es.json' with { type: 'json' };
import fr from '../../src/locales/fr.json' with { type: 'json' };

const PTCGL = `Pokémon: 12
4 Dreepy TWM 128
4 Drakloak TWM 129
3 Dragapult ex TWM 130
1 Fezandipiti ex SFA 38

Trainer: 40
4 Arven SVI 166
4 Iono PAL 185
4 Ultra Ball SVI 196
4 Rare Candy SVI 191
4 Buddy-Buddy Poffin TEF 144
4 Nest Ball SVI 181
4 Counter Catcher PAR 160
4 Night Stretcher SFA 61
4 Professor's Research JTG 155
4 Boss's Orders PAL 172

Energy: 8
4 Basic {P} Energy SVE 5
4 Fire Energy SVE 2

Total Cards: 60`;

test('reads a PTCGL export into sections', () => {
  const deck = parseDecklist(PTCGL);
  assert.equal(deck.total, 60);
  assert.deepEqual(deck.problems, []);
  assert.deepEqual(deck.cards[0], { count: 4, name: 'Dreepy', set: 'TWM', number: '128', section: 'pokemon' });
  assert.equal(deck.cards.find(card => card.name === "Professor's Research")?.section, 'trainer');
  assert.equal(deck.cards.at(-1)?.section, 'energy');
});

test('reads bare lines with no headers or set codes', () => {
  const deck = parseDecklist('4 Ultra Ball\n2 Psychic Energy');
  assert.deepEqual(
    deck.cards.map(card => [card.count, card.name, card.set, card.section]),
    [
      [4, 'Ultra Ball', '', 'pokemon'],
      [2, 'Psychic Energy', '', 'energy']
    ]
  );
});

test('reports the wrong size, too many copies and unread lines', () => {
  const deck = parseDecklist('5 Iono PAL 185\n3 Iono PAL 254\nsome note');
  assert.equal(deck.total, 8);
  assert.deepEqual(deck.unread, ['some note']);
  assert.deepEqual(deck.problems, [
    '8 cards (a deck is 60)',
    '8 copies of Iono (the limit is 4)',
    '1 line not read as a card'
  ]);
});

test('each problem reads in every language the site is written in', () => {
  const problems = ['5 Iono PAL 185\nsome note', '5 Iono PAL 185\nsome note\nanother'].flatMap(
    text => parseDecklist(text).problems
  );
  for (const [language, catalog] of Object.entries({ de, es, fr })) {
    setTranslations(language as 'de', catalog);
    for (const problem of problems) {
      assert.notEqual(translateMessage(problem), problem, `${language}: ${problem}`);
    }
    assert.match(translateMessage(problems[1]!), /5 .+ Iono .+4/);
    assert.match(translateMessage(parseDecklist('5 Judge DRI 167').problems[1]!), / Judge /, 'a card keeps its name');
  }
  setTranslations('en', {});
});

test('basic energy is exempt from the copy limit', () => {
  assert.ok(isBasicEnergy('Basic {D} Energy'));
  assert.ok(isBasicEnergy('Darkness Energy'));
  assert.ok(!isBasicEnergy('Jet Energy'));
  const deck = parseDecklist('10 Basic {P} Energy SVE 5');
  assert.ok(!deck.problems.some(problem => problem.includes('copies')));
});

test('reads an older export that gives basic energy the set code Energy', () => {
  const deck = parseDecklist('Energy: 10\n10 Basic {L} Energy Energy 4');
  assert.deepEqual(deck.cards[0], {
    count: 10,
    name: 'Basic {L} Energy',
    set: 'Energy',
    number: '4',
    section: 'energy'
  });
  assert.equal(
    deck.problems.some(problem => problem.includes('copies')),
    false
  );
});

test('reads a list with lone CR line endings', () => {
  const deck = parseDecklist(PTCGL.replace(/\n/g, '\r'));
  assert.equal(deck.total, 60);
  assert.deepEqual(deck.problems, []);
});

test('reads a Pokémon header written with a combining accent', () => {
  const deck = parseDecklist(PTCGL.replace('Pokémon: 12', 'Pokémon: 12'));
  assert.deepEqual(deck.unread, []);
  assert.deepEqual(deck.problems, []);
});

test('reads a set code with no number, one that starts with a digit, and a note after the print', () => {
  const deck = parseDecklist(
    '4 Snover MEG\n3 Ultra Ball 30C 128\n1 Mew ex PAF 216 (PROXY)\n2 Arceus VSTAR\n2 Mewtwo & Mew GX\n4 Grass Energy'
  );
  assert.deepEqual(
    deck.cards.map(card => [card.name, card.set, card.number]),
    [
      ['Snover', 'MEG', ''],
      ['Ultra Ball', '30C', '128'],
      ['Mew ex', 'PAF', '216'],
      ['Arceus VSTAR', '', ''],
      ['Mewtwo & Mew GX', '', ''],
      ['Grass Energy', '', '']
    ]
  );
  assert.deepEqual(deck.unread, []);
});
