/** Which passage of a hit the word search shows (personal-data's rule, owner 2026-12-24). Names are invented. */
import { describe, expect, it } from 'vitest';

import {
  asksForPerson,
  namesPerson,
  onSanctions,
  passageOf,
  type PassageAct,
} from '@/modules/legal/core/v2/search-passages.js';

const open: PassageAct = { open: true, sanctions: false };

describe('namesPerson', () => {
  it.each([
    'proprietar Xantor Maria, suprafața 200 mp',
    'MARIA XANTOR',
    'Qvelbec Dumitru',
    'Ștefan Yrsa-Qvelbec',
    'Ştefan Yrsa',
    'teren <em>Ion</em> Xantor',
    'Gh. Xantor Ion',
    'Popescu I. Xantor',
    'Popescu    Xantor',
    'Popescu I.',
    'I. Popescu',
    'Popescu I. A. B. Xantor',
    'Popescu, Ion',
    'Popescu | Xantor',
    'Popescu │ Xantor',
    'Popescu – Xantor',
    'S\u0326tefan Yrsa',
    // what stands before the name does not matter
    'comuna Qvelbec, Popescu Ion, 2 ha',
    'str. Qvelbec, Popescu Ion',
    'Comuna Qvelbec: Xantor Radu',
    'Spitalul Clinic Maria Xantor',
  ])('finds a known name word beside a word with a capital: %s', (text) => {
    expect(namesPerson(text)).toBe(true);
  });

  it.each([
    'privind registrul public al terenurilor',
    'Maria, sora sa',
    'fructe de marin proaspete',
    'Consiliul Uniunii Europene',
    'Popescu, 2 ha, Xantor',
    'Popescu; Xantor',
  ])('finds none in single words and in words apart: %s', (text) => {
    expect(namesPerson(text)).toBe(false);
  });
});

describe('asksForPerson', () => {
  it.each([
    'ion popescu',
    'Popescu Ion',
    'decizia ION POPESCU',
    'maria-ioana popescu',
    'stefan popescu',
    'popescu i. ion',
    // one first name is enough in a short search
    'ion xantor',
    'decizia xantor maria',
    'decizia comisiei xantor maria',
    // common first names of the longer list
    'stefan xantor',
    'Ștefan Xantor',
    'xantor mihai',
    'radu xantor',
    // a first name that is a place as well, beside a name word
    'victoria popescu',
    'traian ionescu',
  ])('is a search for a person: %s', (q) => {
    expect(asksForPerson(q)).toBe(true);
  });
  it.each([
    'codul fiscal',
    'impozit teren',
    'maria',
    'ion de calciu',
    // first names that are places or plain words as well
    'județul Constanța',
    'port constanta',
    'podul traian',
    'orașul Victoria',
    'floarea soarelui',
    'decizia comisiei locale xantor maria',
    'x',
    '',
  ])('is none: %s', (q) => {
    expect(asksForPerson(q)).toBe(false);
  });
});

describe('onSanctions', () => {
  it.each([
    'privind punerea în aplicare a sancțiunilor internaționale',
    'privind anumite măsuri restrictive specifice împotriva unor persoane',
    'pentru publicarea Rezoluției Consiliului de Securitate al ONU 1 (2000)',
    'privind blocarea fondurilor și a resurselor economice',
    'privind înghețarea fondurilor',
    'procedura blocării fondurilor',
    'pentru aprobarea listei persoanelor fizice și juridice suspecte de acte de terorism',
    'prin care se instituie anumite restricții specifice în relațiile economice cu un stat',
  ])('knows the act by its title or subject: %s', (text) => {
    expect(onSanctions(text)).toBe(true);
  });
  it.each([
    'pentru prevenirea și combaterea spălării banilor și finanțării terorismului',
    'privind sancțiunile contravenționale',
    'privind restricțiile de circulație',
    'privind securitatea și sănătatea în muncă',
    'privind Consiliul de securitate și sănătate în muncă',
  ])('takes no other act for one: %s', (text) => {
    expect(onSanctions(text)).toBe(false);
  });
  it('reads a long line in no time', () => {
    const start = performance.now();
    expect(onSanctions('list'.repeat(50_000))).toBe(false);
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe('passageOf', () => {
  const named = 'proprietar Xantor Maria';
  const plain = 'impozitul pe teren';
  const closed: PassageAct = { open: false, sanctions: false };
  const listed: PassageAct = { open: true, sanctions: true };
  const closedListed: PassageAct = { open: false, sanctions: true };

  // the rule as agreed on 2026-12-24: [match, act, passage, any other search, a person's name]
  it.each([
    ['text', open, plain, 'shown', 'act'],
    ['text', open, named, 'place', 'act'],
    ['provision', open, plain, 'shown', 'act'],
    ['provision', open, named, 'place', 'act'],
    ['provision', closed, plain, 'act', 'act'],
    ['provision', closed, named, 'act', 'act'],
    ['text', closed, plain, 'none', 'none'],
    ['text', closed, named, 'none', 'none'],
    ['article', open, plain, 'shown', 'shown'],
    ['article', open, named, 'shown', 'shown'],
    ['article', closed, plain, 'shown', 'shown'],
    ['article', closed, named, 'place', 'act'],
    ['article', listed, plain, 'place', 'act'],
    ['article', closedListed, plain, 'place', 'act'],
    ['text', listed, plain, 'place', 'act'],
    ['provision', listed, plain, 'place', 'act'],
    ['provision', closedListed, plain, 'act', 'act'],
    ['text', closedListed, plain, 'none', 'none'],
  ] as const)('%s, %o, "%s": %s, for a person %s', (where, act, passage, other, person) => {
    expect(passageOf(passage, where, act, false)).toBe(other);
    expect(passageOf(passage, where, act, true)).toBe(person);
  });

  it('has no passage to show without a snippet', () => {
    expect(passageOf(null, 'article', open, false)).toBe('place');
    expect(passageOf(null, 'article', open, true)).toBe('place');
    expect(passageOf(null, 'article', closed, false)).toBe('place');
    expect(passageOf(null, 'article', closed, true)).toBe('act');
    expect(passageOf(null, 'text', open, false)).toBe('place');
  });
});
