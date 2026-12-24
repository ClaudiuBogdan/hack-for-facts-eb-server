/** Private people in a text: the shared examples of both rules, and a name that comes again. */
import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { GIVEN_NAMES, MORE_SURNAMES, SURNAMES } from '@/common/privacy/person-name-lists.js';
import {
  homeAddressRanges,
  knownNames,
  personNameRanges,
  sameNameRanges,
  type PrivateRange,
} from '@/common/privacy/private-person.js';

import cases from '../../../fixtures/procurement/private-person-cases.json' with { type: 'json' };

const put = (text: string, ranges: readonly PrivateRange[], mark: string): string =>
  [...ranges]
    .reverse()
    .reduce((out, { start, end }) => out.slice(0, start) + mark + out.slice(end), text);

describe('private people in a text', () => {
  it.each(cases.names)('names: "$text"', ({ text, served }) => {
    expect(put(text, personNameRanges(text), '[nume]')).toBe(served);
    expect(personNameRanges(served)).toEqual([]);
  });

  it.each(cases.addresses)('home addresses: "$text"', ({ text, served }) => {
    expect(put(text, homeAddressRanges(text), '[adresa]')).toBe(served);
    expect(homeAddressRanges(served)).toEqual([]);
  });

  it.each([
    // Any white space between the words of a name.
    ['Ochelari pentru beneficiara Popescu\nAna', 'Ochelari pentru beneficiara [nume]'],
    ['Ochelari pentru beneficiara Popescu\u00A0Ana', 'Ochelari pentru beneficiara [nume]'],
    // Words that only look like a book, an office or an institution's staff.
    [
      'Ochelari de vedere (Popescu Hadasa), furnizor autorizat',
      'Ochelari de vedere ([nume]), furnizor autorizat',
    ],
    [
      'Scaun cu rotile, tratament pentru Popescu Hadasa',
      'Scaun cu rotile, tratament pentru [nume]',
    ],
    [
      'Analize beneficiar Popescu Betuel, Spitalul Universitar',
      'Analize beneficiar [nume], Spitalul Universitar',
    ],
    [
      'Medicamente beneficiar Popescu Betuel, Universitatea Exemplu',
      'Medicamente beneficiar Popescu Betuel, Universitatea Exemplu',
    ],
    [
      'Analize beneficiar Popescu Betuel, studii postuniversitare',
      'Analize beneficiar Popescu Betuel, studii postuniversitare',
    ],
    // An age behind each name of a list.
    [
      'beneficiarii Popescu Hadasa (12 ani), Ionescu Vilian (13 ani)',
      'beneficiarii [nume] (12 ani), [nume] (13 ani)',
    ],
    // Places, companies and institutions that carry a person's name.
    ['Tratament fitosanitar pentru Alba Iulia', 'Tratament fitosanitar pentru Alba Iulia'],
    ['Analize medicale (Regina Maria)', 'Analize medicale (Regina Maria)'],
    ['Lucrari pentru beneficiarul Popa Impex', 'Lucrari pentru beneficiarul Popa Impex'],
  ])('tells a name from what stands around it: %j', (text, served) => {
    expect(put(text, personNameRanges(text), '[nume]')).toBe(served);
  });

  it.each([
    [
      'fiica sa, domiciliata in Exemplu, str. Lunga nr. 12',
      'fiica sa, domiciliata in Exemplu, [adresa]',
    ],
    ['str. Mica SA, domiciliata in Exemplu, str. Lunga nr. 12', null],
    [
      'domiciliata in Exemplu, str. Lunga nr. 12 bl. 3 sc. B et. 2 ap. 14',
      'domiciliata in Exemplu, [adresa]',
    ],
    ['domiciliata in Exemplu, teren cad. 123, str. Lunga nr. 12', null],
  ])('reads an address behind a name: %j', (rest, served) => {
    const text = `Popescu Hadasa si ${rest}`;
    expect(put(text, homeAddressRanges(text), '[adresa]')).toBe(
      `Popescu Hadasa si ${served ?? rest}`
    );
  });

  it('finds a known name again without a role, in any order, case and accents', () => {
    const again = (text: string): string =>
      put(text, sameNameRanges(text, knownNames(['Popescu Hadasa-Eusebia'])), '[nume]');
    expect(again('Ochelari Hadasa Popescu, factura 1')).toBe('Ochelari [nume], factura 1');
    expect(again('OCHELARI POPESCU HADASA EUSEBIA')).toBe('OCHELARI [nume]');
    expect(again('Pópescu Hădasa')).toBe('[nume]');
    // One of its words alone is no person, and neither are two far apart.
    expect(again('Strada Popescu nr. 1')).toBe('Strada Popescu nr. 1');
    expect(again('Hadasa are o strada Popescu')).toBe('Hadasa are o strada Popescu');
    // A surname that is in no list belongs to the name, wherever it stands.
    const rare = knownNames(['Dasulescu Hadasa Eusebia']);
    for (const text of ['Dasulescu Hadasa', 'HADASA EUSEBIA DASULESCU', 'Hadasa Dasulescu Eusebia'])
      expect(
        put(`Rame ${text}, 1 buc`, sameNameRanges(`Rame ${text}, 1 buc`, rare), '[nume]')
      ).toBe('Rame [nume], 1 buc');
    // A word that comes twice belongs to both places.
    const twice = 'Hadasa Popescu Hadasa';
    expect(sameNameRanges(twice, knownNames(['Popescu Hadasa']))).toEqual([
      { start: 0, end: twice.length },
    ]);
    // With one listed word, the others stand for the name without it too.
    const oneListed = knownNames(['Hadasa Dasulescu Exemplescu']);
    expect(
      put(
        'Rame Dasulescu Exemplescu',
        sameNameRanges('Rame Dasulescu Exemplescu', oneListed),
        '[nume]'
      )
    ).toBe('Rame [nume]');
    // Of a name that ran on into other words, a place without a listed word is no name.
    const ranOn = knownNames(['POPESCU HADASA PROTEZA SOLD']);
    expect(sameNameRanges('Proteza sold cimentata', ranOn)).toEqual([]);
    expect(put('Rame Hadasa Popescu', sameNameRanges('Rame Hadasa Popescu', ranOn), '[nume]')).toBe(
      'Rame [nume]'
    );
    expect(sameNameRanges('Popescu Hadasa', knownNames([]))).toEqual([]);
    expect(sameNameRanges('Popescu Hadasa', knownNames(['Popescu']))).toEqual([]);
  });

  it.each([
    // Between the words of one name: no bracket, and before a word of no list only spaces and hyphens.
    ['Popescu Hadasa', 'Rame Popescu (Hadasa)', 'Rame Popescu (Hadasa)'],
    ['Dasulescu Hadasa', 'Rame Hadasa, Dasulescu', 'Rame Hadasa, Dasulescu'],
    ['Dasulescu Hadasa', 'Rame Dasulescu, Hadasa', 'Rame [nume]'],
    ['Dasulescu Hadasa', 'Rame Hadasa-Dasulescu', 'Rame [nume]'],
    // Of a practice's name only the listed words name the person.
    ['Birou Notarial Dasulescu Hadasa Popescu', 'Rame Popescu Hadasa', 'Rame [nume]'],
    ['Birou Notarial Dasulescu Hadasa Popescu', 'Birou Notarial', 'Birou Notarial'],
    ['Birou Notarial Dasulescu Hadasa Popescu', 'Rame Dasulescu Hadasa', 'Rame Dasulescu Hadasa'],
  ])('knows %j again, or not: %j', (name, text, served) => {
    expect(put(text, sameNameRanges(text, knownNames([name])), '[nume]')).toBe(served);
  });

  it.each([
    // The surname of no list before two given names, and names of four words.
    [
      'Analize medicale, sala verde: Dasulescu Hadasa Eusebia',
      'Analize medicale, sala verde: [nume]',
    ],
    ['Fizioterapie Popescu Hadasa Eusebia Betuel', 'Fizioterapie [nume]'],
    // The profession stands behind the whole name.
    ['Fizioterapie Popescu Hadasa Eusebia, medic', 'Fizioterapie Popescu Hadasa Eusebia, medic'],
    // One word twice is no name, and behind a street's name nothing more is read.
    ['Fizioterapie Hadasa Hadasa', 'Fizioterapie Hadasa Hadasa'],
    [
      'Fizioterapie str. Popescu Hadasa Betuel Ionescu',
      'Fizioterapie str. Popescu Hadasa Betuel Ionescu',
    ],
  ])('reads a bare name behind a service: %j', (text, served) => {
    expect(put(text, personNameRanges(text), '[nume]')).toBe(served);
  });

  it('reads a long text in a time that grows with its length', () => {
    // An open bracket, then hyphens to the end: each stands in a word or between two.
    const started = performance.now();
    for (const text of ['ochelari (' + 'a-'.repeat(2000), 'ochelari (' + 'ab-'.repeat(1500) + '1)'])
      expect(personNameRanges(text)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('pins the word lists', () => {
    const digest = (words: ReadonlySet<string>): string =>
      createHash('sha256')
        .update([...words].join(' '))
        .digest('hex')
        .slice(0, 16);
    expect([GIVEN_NAMES.size, digest(GIVEN_NAMES)]).toEqual([3645, '0a4827a7094d9d4e']);
    expect([SURNAMES.size, digest(SURNAMES)]).toEqual([851, 'eac81d21e47ab54c']);
    expect([MORE_SURNAMES.size, digest(MORE_SURNAMES)]).toEqual([6128, 'fe0aee0feabd4a87']);
  });
});
