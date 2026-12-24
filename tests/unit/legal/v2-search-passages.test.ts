/** Which passage of a hit the word search shows (personal-data's rule, owner 2026-12-24). Names are invented. */
import { describe, expect, it } from 'vitest';

import {
  asksForPerson,
  namesPerson,
  onSanctions,
  passageOf,
  type PassageAct,
} from '@/modules/legal/core/v2/search-passages.js';

const open: PassageAct = { open: true, sanctions: false, individual: false };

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
    // a form of address is enough, whatever follows it
    'Domnul Xantor Qvelbec se numește în funcția de judecător.',
    'DOAMNA XANTOR QVELBEC',
    'domnului plutonier adjutant Xantor Qvelbec',
    'domnului general de brigadă cu o stea Xantor',
    'doamnei prof. univ. dr. Xantor',
    'Domnii Xantor și Qvelbec',
    'domnişoara Xantor',
    'se acordă <em>domnului</em> <em>Xantor</em>',
    'reprezentată de dl Xantor',
    'reprezentată de dl. ing. Xantor',
    'dna Xantor',
    'Dl. Qvelbec',
    'dnă Xantor',
    'dl. col. (r) Xantor',
    'Dna. prof. Qvelbec',
    'dna general de brigadă cu o stea Xantor',
    '1. dl Xantor',
    'd-na Xantor',
    'D-lui Xantor',
    'd\u2011nei Xantor',
    'cererea dnei Xantor',
    'domnule Xantor',
    'd-nilor Xantor și Qvelbec',
    'd-șoara Xantor',
    'd-rei Xantor',
    'd- na Xantor',
    'd-\nna Xantor',
    'd\u2212na Xantor',
    'dom\u00adnului Xantor',
    'dom\u200bnului Xantor',
    'Pop\u00adescu Xantor',
    'domnul\u200bXantor',
    'dl\ufeffXantor',
    'Popescu\ufeffIon',
    'administrator, dl Xantor',
    'și/sau dl Xantor',
  ])('finds a form of address, or a known name word beside a word with a capital: %s', (text) => {
    expect(namesPerson(text)).toBe(true);
  });

  it.each([
    'privind registrul public al terenurilor',
    'Maria, sora sa',
    'fructe de marin proaspete',
    'Consiliul Uniunii Europene',
    'Popescu, 2 ha, Xantor',
    'Popescu; Xantor',
    'domnia legii',
    'domeniul public',
    'condamna',
    'da, la nr. 5 lit. d',
    // the short forms are other words as well
    'hemoglobina sub 10 g/dl la Pacienți',
    'LDL peste 190 mg / dl la pacienții cu Diabet',
    '5 dl Apă',
    'calciu în mg dL Valori',
    'sare DL Tartric',
    'procurori din cadrul DNA București',
    'extracția DNA Uman',
    'un dl și o jumătate de apă distilată se adaugă în Vas',
    'la un dl de soluție cu pH neutru',
  ])('finds none in single words and in words apart: %s', (text) => {
    expect(namesPerson(text)).toBe(false);
  });

  it('reads a long text after a short form in no time', () => {
    const start = performance.now();
    expect(namesPerson(`dl ${'a'.repeat(50_000)}`)).toBe(false);
    expect(namesPerson(`dl ${'a '.repeat(50_000)}`)).toBe(false);
    expect(namesPerson(`${'1 '.repeat(20_000)}dl x`)).toBe(false);
    expect(performance.now() - start).toBeLessThan(500);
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
  const closed: PassageAct = { ...open, open: false };
  const listed: PassageAct = { ...open, sanctions: true };
  const closedListed: PassageAct = { ...open, open: false, sanctions: true };
  const persons: PassageAct = { ...open, open: false, individual: true };
  const pardon = 'Xantor Qvelbec, născut la 1 ianuarie 1900, condamnat la 2 ani închisoare';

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
    // about single persons: no passage, whatever it says
    ['article', persons, pardon, 'place', 'act'],
    ['article', persons, plain, 'place', 'act'],
    ['provision', persons, pardon, 'act', 'act'],
    ['text', persons, pardon, 'none', 'none'],
    // the kind of the act decides, not the text
    ['article', open, pardon, 'shown', 'shown'],
  ] as const)('%s, %o, "%s": %s, for a person %s', (where, act, passage, other, person) => {
    expect(passageOf(passage, where, act, false)).toBe(other);
    expect(passageOf(passage, where, act, true)).toBe(person);
  });

  it('judges the words before the passage with it', () => {
    const said = (before: string, act: PassageAct, where: 'article' | 'text' = 'article') =>
      passageOf('Xantor, impozitul pe teren', where, act, false, before);
    expect(said('reprezentată de dl. ', closed)).toBe('place');
    expect(said('de doamna prof. univ. dr. ', closed)).toBe('place');
    expect(said('formulată de Popescu ', open, 'text')).toBe('place');
    expect(said('formulată de comisie. ', closed)).toBe('shown');
    // they only ever hold back more
    for (const before of ['', 'pct. 3\n', 'administrator/'])
      expect(passageOf('dl Xantor, impozit', 'article', closed, false, before)).toBe('place');
    expect(said('reprezentată de dl. ', open)).toBe('shown');
  });

  it('has no passage to show without a snippet', () => {
    expect(passageOf(null, 'article', open, false)).toBe('place');
    expect(passageOf(null, 'article', open, true)).toBe('place');
    expect(passageOf(null, 'article', closed, false)).toBe('place');
    expect(passageOf(null, 'article', closed, true)).toBe('act');
    expect(passageOf(null, 'text', open, false)).toBe('place');
  });
});
