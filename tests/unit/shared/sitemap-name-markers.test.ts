/**
 * Shared Kernel — the legal-form marker of a natural person in an organization name (personal-data's
 * condition for the buyer list, 1 Dec 2026): a whole word II, PFA or IF (dotted or spaced too), or
 * the words PERSOANA FIZICA AUTORIZATA, INTREPRINDERE INDIVIDUALA or INTREPRINDERE FAMILIALA, in
 * any case and with any diacritics (both cedilla and comma forms of ș and ț).
 *
 * Every name below is invented.
 */
import { describe, expect, it } from 'vitest';

import { hasNaturalPersonFormMarker, isBlankName } from '@/modules/shared/core/sitemap.js';

describe('the natural-person legal-form marker of a name', () => {
  it.each([
    'POPESCUTEST VASILE II',
    'Popescutest Vasile ii',
    'II POPESCUTEST VASILE',
    'POPESCUTEST VASILE I.I.',
    'POPESCUTEST VASILE I I',
    'POPESCUTEST VASILE PFA',
    'POPESCUTEST VASILE P.F.A.',
    'POPESCUTEST VASILE P F A',
    'POPESCUTEST-PFA',
    'POPESCUTEST VASILE IF',
    'POPESCUTEST VASILE I.F.',
    'POPESCUTEST VASILE PERSOANA FIZICA AUTORIZATA',
    'POPESCUTEST VASILE PERSOANĂ FIZICĂ AUTORIZATĂ',
    'POPESCUTEST VASILE ÎNTREPRINDERE INDIVIDUALĂ',
    'popescutest vasile întreprindere familială',
    'POPESCUTEST VASILE INTREPRINDERE   FAMILIALA',
    // ș and ț in both their cedilla and comma forms fold alike.
    'ȘTEFĂNESCUTEST ȚIBERIU PFA',
    'ŞTEFĂNESCUTEST ŢIBERIU II',
    // Split or partly dotted forms.
    'POPESCUTEST VASILE P.FA.',
    'POPESCUTEST VASILE PF.A',
    'POPESCUTEST VASILE S.C. I.F.',
    // Characters that hide a marker: a modifier apostrophe, a soft hyphen, a zero-width joiner,
    // a dotless i, full-width letters.
    'POPESCUTEST\u02BCPFA',
    'POPESCUTEST P\u00ADFA',
    'POPESCUTEST P\u200DFA',
    'POPESCUTEST \u0131\u0131',
    'POPESCUTEST \uFF30\uFF26\uFF21',
    // A zero-width space between words, a Hangul filler, a line-break hyphen, small capitals.
    'TESTARE\u200BPFA',
    'TESTARE PERSOANĂ\u200BFIZICĂ\u200BAUTORIZATĂ',
    'TESTARE P\u3164FA',
    'TESTARE PERSOANĂ FI-\nZICĂ AUTORIZATĂ',
    'TESTARE ÎNTREPRINDEREINDIVIDUALĂ',
    'TESTARE \u1D18\uA730\u1D00',
    'TESTARE \u026A\u026A',
    // AF (asociație familială) and PF (persoană fizică), as II, PFA and IF are read (personal-data,
    // 3 Dec 2026): whole, dotted, spaced or joined by any non-letter.
    'TESTARE ION AF',
    'TESTARE ION A.F.',
    'TESTARE ION A F',
    'TESTARE A&F',
    'TESTARE ION PF',
    'testare ion p.f.',
    'TESTARE ION \uFF30\uFF26',
    'TESTARE ASOCIATIE FAMILIALA',
    'TESTARE ASOCIAȚIE FAMILIALĂ',
    'TESTARE PERSOANĂ FIZICĂ',
  ])('finds a marker in %s', (name) => {
    expect(hasNaturalPersonFormMarker(name)).toBe(true);
  });

  it.each([
    'PRIMARIA COMUNEI TESTARE',
    'SCOALA GIMNAZIALA NR. III TESTARE',
    'PFAFF TESTARE SRL',
    'TESTARE AFIS SRL',
    'TESTARE PFC SRL',
    'SAFTESTARE SRL',
    'TESTARE PERSOANA JURIDICA FAMILIARA',
    'TESTARE IIF SA',
    'SPITALUL CLINIC JUDETEAN TESTARE',
    'TESTARE INTREPRINDEREA DE TRANSPORT SA',
    'PERSOANA JURIDICA TESTARE',
    'COMPANIA DE APA TESTARE',
    // II as the tail of a word after a letter with a diacritic: the letter folds into the word,
    // never a word break (in both the comma and the cedilla forms, and in other cases).
    'TESTARE FICTIVAȘII',
    'TESTARE FICTIVAŞII',
    'TESTARE FICTIVAȚII',
    'TESTARE FICTIVAŢII',
    'TESTARE FICTIVĂII',
    'testare fictivașii',
    'TESTARE FICTIVAȘIF',
    'TESTARE FICTIVAȘPFA',
    '',
  ])('finds none in %s', (name) => {
    expect(hasNaturalPersonFormMarker(name)).toBe(false);
  });
});

describe('a name with nothing to test', () => {
  it.each(['', ' ', ' \u200B ', '-.-', '\u3164'])('reads %j as blank', (name) => {
    expect(isBlankName(name)).toBe(true);
  });

  it('reads a name with a letter or a digit as not blank', () => {
    expect(isBlankName('A')).toBe(false);
    expect(isBlankName('7')).toBe(false);
  });
});
