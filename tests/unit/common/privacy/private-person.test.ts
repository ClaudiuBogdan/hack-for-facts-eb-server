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
      'Ochelari de vedere (Popescu Ana), furnizor autorizat',
      'Ochelari de vedere ([nume]), furnizor autorizat',
    ],
    ['Scaun cu rotile, tratament pentru Popescu Ana', 'Scaun cu rotile, tratament pentru [nume]'],
    [
      'Analize beneficiar Popescu Ion, Spitalul Universitar',
      'Analize beneficiar [nume], Spitalul Universitar',
    ],
    [
      'Analize beneficiar Popescu Ion, Universitatea Exemplu',
      'Analize beneficiar Popescu Ion, Universitatea Exemplu',
    ],
    [
      'Analize beneficiar Popescu Ion, studii postuniversitare',
      'Analize beneficiar Popescu Ion, studii postuniversitare',
    ],
    // An age behind each name of a list.
    [
      'beneficiarii Popescu Ana (12 ani), Ionescu Dan (13 ani)',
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
    const text = `Popescu Ana si ${rest}`;
    expect(put(text, homeAddressRanges(text), '[adresa]')).toBe(`Popescu Ana si ${served ?? rest}`);
  });

  it('finds a known name again without a role, in any order, case and accents', () => {
    const again = (text: string): string =>
      put(text, sameNameRanges(text, knownNames(['Popescu Ana-Maria'])), '[nume]');
    expect(again('Ochelari Ana Popescu, factura 1')).toBe('Ochelari [nume], factura 1');
    expect(again('OCHELARI POPESCU ANA MARIA')).toBe('OCHELARI [nume]');
    expect(again('Pópescu Ană')).toBe('[nume]');
    // One of its words alone is no person, and neither are two far apart.
    expect(again('Strada Popescu nr. 1')).toBe('Strada Popescu nr. 1');
    expect(again('Ana are o strada Popescu')).toBe('Ana are o strada Popescu');
    // Of a name that ran on into other words, only its listed words count.
    const ranOn = knownNames(['POPESCU ANA PROTEZA SOLD']);
    expect(sameNameRanges('Proteza sold cimentata', ranOn)).toEqual([]);
    expect(put('Rame Ana Popescu', sameNameRanges('Rame Ana Popescu', ranOn), '[nume]')).toBe(
      'Rame [nume]'
    );
    expect(sameNameRanges('Popescu Ana', knownNames([]))).toEqual([]);
    expect(sameNameRanges('Popescu Ana', knownNames(['Popescu']))).toEqual([]);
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
