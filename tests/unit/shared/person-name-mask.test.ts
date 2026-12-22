/**
 * Kernel — the served name of a natural-person form.
 *
 * Two pure functions: the rule (which registry forms are a natural person's)
 * and the mask (how such a name is written). Every expected value is derived
 * by hand from the rule's text; the names are invented.
 */
import { describe, expect, it } from 'vitest';

import {
  COMPANY_LEGAL_FORMS,
  NATURAL_PERSON_LEGAL_FORMS,
  isNaturalPersonCode,
  isNaturalPersonForm,
  isKeptPersonWord,
  isPracticeName,
  maskPersonName,
  maskPersonWord,
  type RegistryRecord,
} from '@/modules/shared/core/person-name-mask.js';

describe('isNaturalPersonForm', () => {
  it('takes a profile whose eligibility reason says so, whatever its legal form', () => {
    expect(isNaturalPersonForm({ eligibilityReason: 'natural_person_form', legalForm: null })).toBe(
      true
    );
    expect(
      isNaturalPersonForm({ eligibilityReason: 'natural_person_form', legalForm: 'SRL' })
    ).toBe(true);
  });

  it.each(['PF', 'PFA', 'II', 'IF', 'AF'])('takes the legal form %s under any reason', (form) => {
    expect(isNaturalPersonForm({ eligibilityReason: null, legalForm: form })).toBe(true);
    expect(isNaturalPersonForm({ eligibilityReason: 'another_reason', legalForm: form })).toBe(
      true
    );
  });

  it('takes a form this platform does not know', () => {
    const reason = 'legal_form_unknown_code';
    expect(isNaturalPersonForm({ eligibilityReason: reason, legalForm: 'XYZ' })).toBe(true);
    expect(isNaturalPersonForm({ eligibilityReason: reason, legalForm: null })).toBe(true);
  });

  it('reads a form without its white space, in any case', () => {
    expect(isNaturalPersonForm({ eligibilityReason: null, legalForm: 'pfa' })).toBe(true);
    expect(isNaturalPersonForm({ eligibilityReason: null, legalForm: ' P F A\u00a0' })).toBe(true);
  });

  // The two facts alone do not say which forms were recorded: the record does.
  it.each(['legal_form_multiple_values', 'legal_form_unresolved', 'legal_form_unverified'])(
    'leaves a profile that shows no form to its record: %s',
    (reason) => {
      expect(isNaturalPersonForm({ eligibilityReason: reason, legalForm: null })).toBe(false);
    }
  );

  it('lists exactly those five forms', () => {
    expect([...NATURAL_PERSON_LEGAL_FORMS].sort()).toEqual(['AF', 'IF', 'II', 'PF', 'PFA']);
  });

  it.each([
    ['a limited company', { eligibilityReason: 'legal_person', legalForm: 'SRL' }],
    ['a profile that states neither', { eligibilityReason: null, legalForm: null }],
    ['a form with dots', { eligibilityReason: null, legalForm: 'P.F.A.' }],
    ['a longer form that starts like one', { eligibilityReason: null, legalForm: 'IFN' }],
    ['a reason that only resembles it', { eligibilityReason: 'natural_person', legalForm: 'SRL' }],
    ['a form not verified', { eligibilityReason: 'legal_form_unverified', legalForm: 'OC1' }],
  ])('does not take %s', (_label, form) => {
    expect(isNaturalPersonForm(form)).toBe(false);
  });
});

describe('isNaturalPersonCode', () => {
  /** A code one edition records. */
  const isPerson = (one: RegistryRecord): boolean => isNaturalPersonCode([one]);
  const record = (over: Partial<RegistryRecord>): RegistryRecord => ({
    eligibilityReason: 'legal_form_multiple_values',
    legalForm: null,
    served: true,
    recordedForms: ['SA', 'SRL'],
    ...over,
  });

  it('leaves a code recorded only under forms of companies', () => {
    expect(isPerson(record({}))).toBe(false);
    expect(isPerson(record({ served: false }))).toBe(false);
    expect(isPerson(record({ recordedForms: ['OC1', 'SRL'] }))).toBe(false);
    expect(isPerson(record({ recordedForms: [' s r l ', 'sa'] }))).toBe(false);
  });

  it.each([true, false])(
    'takes one recorded form of a person beside any other, in any edition (served: %s)',
    (served) => {
      for (const form of NATURAL_PERSON_LEGAL_FORMS) {
        expect(isPerson(record({ served, recordedForms: ['SRL', form] }))).toBe(true);
      }
      expect(isPerson(record({ served, recordedForms: ['SRL', ' p fa'] }))).toBe(true);
      // The profile shows a company's form; a row beside it records a person's.
      expect(
        isPerson({
          eligibilityReason: null,
          legalForm: 'SRL',
          served,
          recordedForms: ['PFA', 'SRL'],
        })
      ).toBe(true);
    }
  );

  it('takes a recorded form this platform does not know', () => {
    expect(isPerson(record({ recordedForms: ['SRL', 'P.F.A.'] }))).toBe(true);
    expect(isPerson(record({ served: false, recordedForms: ['XYZ'] }))).toBe(true);
  });

  it('takes a code with no form at all in the served edition, whatever another one records', () => {
    const none = record({ eligibilityReason: 'legal_form_unverified', recordedForms: [] });
    expect(isPerson(none)).toBe(true);
    expect(isNaturalPersonCode([none, record({ served: false })])).toBe(true);
  });

  it('takes a code with no form at all in another edition only when the served one does not have it', () => {
    const none = record({
      eligibilityReason: 'legal_form_unverified',
      recordedForms: [],
      served: false,
    });
    expect(isPerson(none)).toBe(true);
    expect(isNaturalPersonCode([none, record({ served: false })])).toBe(true);
    expect(isNaturalPersonCode([none, record({})])).toBe(false);
    expect(
      isNaturalPersonCode([
        none,
        { eligibilityReason: null, legalForm: 'SRL', served: true, recordedForms: null },
      ])
    ).toBe(false);
  });

  it('leaves a code no edition has', () => {
    expect(isNaturalPersonCode([])).toBe(false);
  });

  it('takes a profile that shows no form when its rows were not read, whatever the edition', () => {
    expect(isPerson(record({ recordedForms: null }))).toBe(true);
    expect(isPerson(record({ recordedForms: null, served: false }))).toBe(true);
  });

  it('takes the shown form when every row records it, without the rows', () => {
    const agreed = { served: true, recordedForms: null };
    expect(isPerson({ ...agreed, eligibilityReason: null, legalForm: 'SRL' })).toBe(false);
    expect(
      isPerson({
        ...agreed,
        eligibilityReason: 'natural_person_form',
        legalForm: 'PFA',
      })
    ).toBe(true);
  });

  it("knows no form as both a person's and a company's", () => {
    expect(COMPANY_LEGAL_FORMS.filter((form) => NATURAL_PERSON_LEGAL_FORMS.includes(form))).toEqual(
      []
    );
    expect(COMPANY_LEGAL_FORMS).toHaveLength(26);
  });
});

describe('maskPersonWord', () => {
  it('is a word as the mask shows it in a name, also when the name has only short words', () => {
    const words = ['QARBIN', 'QAB', 'QA', 'PFA', 'Q*B', 'S\u0326UT\u0326'];
    expect(words.map((word) => maskPersonWord(word, 'QAB QA'))).toEqual([
      ...['QA***N', 'Q*B', 'QA', 'PFA', 'Q*B', 'Ș*Ț'],
    ]);
  });

  it('reads a word that can be a surname as its name does', () => {
    expect(maskPersonWord('notar', 'NOTAR PUBLIC QARBIN')).toBe('notar');
    expect(maskPersonWord('notar', 'NOTAR QARBIN PFA')).toBe('no**r');
    expect(maskPersonWord('cabinet', 'QARBIN')).toBe('cabinet');
  });
});

describe('isKeptPersonWord', () => {
  it('knows the words that name no one, and the short ones between them only in the name of a practice', () => {
    const practice = 'CABINET MEDICAL DE FAMILIE QAB XIW';
    for (const word of ['cabinet', 'Medical', 'de', 'și', 'familie', 'PFA', 'S.R.L.']) {
      expect(isKeptPersonWord(word, practice)).toBe(true);
    }
    for (const word of ['QAB', 'XIW', 'QA']) expect(isKeptPersonWord(word, practice)).toBe(false);
    expect(isKeptPersonWord('de', 'DE QAB PFA')).toBe(false);
    // The digits of a name count for nothing, here as in the mask.
    expect(isKeptPersonWord('notar', 'CABINET1 NOTAR QARBIN')).toBe(true);
    expect(isKeptPersonWord('CABINET1', 'CABINET1 QAB XIW')).toBe(true);
    expect(maskPersonWord('notar', 'CABINET1 NOTAR QARBIN')).toBe('notar');
  });
});

describe('isPracticeName', () => {
  it('says whether a name is that of a practice, by the words that say it', () => {
    for (const name of ['CMI QARBIN', 'C.M.I. QARBIN', 'C M I QARBIN', 'NOTAR PUBLIC QARBIN']) {
      expect(isPracticeName(name)).toBe(true);
    }
    for (const name of ['NOTAR QARBIN PFA', 'QARBIN PFA', 'DE QARBIN', '']) {
      expect(isPracticeName(name)).toBe(false);
    }
  });
});

describe('the words of a practice', () => {
  it.each([
    ['CABINET MEDICAL INDIVIDUAL QARBIN TESTA', 'CABINET MEDICAL INDIVIDUAL QA***N TE**A'],
    [
      'Cabinetul Medical de Medicina Familiei Testescu',
      'Cabinetul Medical de Medicina Familiei Te*****u',
    ],
    ['CABINET STOMATOLOGIC DR. QARBIN', 'CABINET STOMATOLOGIC DR. QA***N'],
    ['C.M.I. QARBIN', 'C.M.I. QA***N'],
    ['CMI Dr. Testescu Qab', 'CMI Dr. Te*****u Q*b'],
    ['QARBIN TESTA PFI', 'QA***N TE**A PFI'],
    ['BIROU NOTARIAL TESTESCU', 'BIROU NOTARIAL TE*****U'],
    ['BIROUL EXECUTORULUI JUDECATORESC QARBIN', 'BIROUL EX*********I JUDECATORESC QA***N'],
    ['EXECUTOR JUDECĂTORESC QARBIN', 'EXECUTOR JUDECĂTORESC QA***N'],
    ['NOTAR PUBLIC QARBIN', 'NOTAR PUBLIC QA***N'],
    ['CABINET DE AVOCAT QARBIN', 'CABINET DE AVOCAT QA***N'],
    ['BIROU INDIVIDUAL DE ARHITECTURĂ QARBIN', 'BIROU INDIVIDUAL DE ARHITECTURĂ QA***N'],
    ['CABINET DE ASISTENȚĂ SOCIALĂ QARBIN', 'CABINET DE ASISTENȚĂ SOCIALĂ QA***N'],
    ['EXPERT CONTABIL QARBIN', 'EXPERT CONTABIL QA***N'],
    ['Expertiză contabilă Testescu', 'Expertiză contabilă Te*****u'],
    ['MEDIC VETERINAR DR. QARBIN', 'MEDIC VETERINAR DR. QA***N'],
    ['ASISTENȚĂ VETERINARĂ QARBIN', 'ASISTENȚĂ VETERINARĂ QA***N'],
    ['MEDICINA MUNCII DOCTOR QARBIN', 'MEDICINA MUNCII DOCTOR QA***N'],
    ['CABINET MEDICAL DOCTOR QARBIN', 'CABINET MEDICAL DOCTOR QA***N'],
    ['CABINET MEDIC PRIMAR QARBIN', 'CABINET MEDIC PRIMAR QA***N'],
    ['ASISTENȚĂ MEDICALĂ DE SPECIALITATE QARBIN', 'ASISTENȚĂ MEDICALĂ DE SPECIALITATE QA***N'],
    ['SĂNĂTATE ȘI MEDICINĂ INTERNĂ QARBIN', 'SĂNĂTATE ȘI MEDICINĂ INTERNĂ QA***N'],
    ['ASISTENTA MEDICA SPECIALITATEA QARBIN', 'ASISTENTA MEDICA SPECIALITATEA QA***N'],
    // A trade by its ending, also misspelled.
    ['CABINET MEDICAL PEDRIATRIE QARBIN', 'CABINET MEDICAL PEDRIATRIE QA***N'],
    ['CARDIOLOGIE, ECOGRAFIE QARBIN', 'CARDIOLOGIE, ECOGRAFIE QA***N'],
    ['FIZIOTERAPIE HOMEOPATIE QARBIN', 'FIZIOTERAPIE HOMEOPATIE QA***N'],
    ['C M I NOTAR QARBIN', 'C M I NOTAR QA***N'],
    ['PSIHOLOG SPECIALIST LOGOPED QARBIN', 'PSIHOLOG SPECIALIST LOGOPED QA***N'],
    ['INSOLVENȚĂ, EVALUARE ȘI CADASTRU QARBIN', 'INSOLVENȚĂ, EVALUARE ȘI CADASTRU QA***N'],
    ['EVALUATOR MEDIATOR CONTABILITATE QARBIN', 'EVALUATOR MEDIATOR CONTABILITATE QA***N'],
    ['PSIHIATRIE RADIOLOGIE KINETOTERAPIE QARBIN', 'PSIHIATRIE RADIOLOGIE KINETOTERAPIE QA***N'],
    ['CABINET MEDICINA GENERALĂ QARBIN', 'CABINET MEDICINA GENERALĂ QA***N'],
    ['CABINET DE AVOCATURĂ ȘI PSIHOLOGIE QARBIN', 'CABINET DE AVOCATURĂ ȘI PSIHOLOGIE QA***N'],
  ])('stay whole beside a hidden name: %s', (name, served) => {
    expect(maskPersonName(name)).toBe(served);
    expect(maskPersonName(served)).toBe(served);
  });

  it.each([
    ...['CABINET MEDICAL INDIVIDUAL', 'CABINET MEDICAL QAB XIW', 'NOTAR PUBLIC QAB', 'CMI QA XI'],
    ...['PSIHOLOG QAB XIW', 'EXPERT CONTABIL QAB', 'MEDIC VETERINAR QAB XIW'],
    ...['CABINET MEDICAL CARDIOLOGIE QAB XIW', 'CABINET MEDICINA GENERALA QAB XIW'],
    ...['CABINET MEDICAL DOCTOR QAB XIW'],
  ])('are never the hidden word: %s gives no name', (name) => {
    expect(maskPersonName(name)).toBeNull();
  });

  it('that can be a surname are hidden in a name with no other word of a practice', () => {
    const known = ['NOTAR', 'AVOCAT', 'PUBLIC', 'EXECUTOR', 'FAMILIE'];
    for (const word of [...known, 'EXPERT', 'MEDIC', 'DOCTOR', 'PRIMAR', 'MEDICA']) {
      const hidden = maskPersonName(`${word} QARBIN PFA`);
      expect(hidden).not.toContain(word);
      expect(hidden).toContain('QA***N PFA');
      expect(maskPersonName(`CABINET ${word} QARBIN`)).toBe(`CABINET ${word} QA***N`);
    }
    // DE and SI stand in any name: they make no practice of it.
    expect(maskPersonName('NOTAR DE QARBIN')).toBe('NO**R DE QA***N');
  });

  it('are read as whole words only', () => {
    expect(maskPersonName('MEDICALESCU CABINETA')).toBe('ME********U CA*****A');
    expect(maskPersonName('ARHITECTU CONTABILU')).toBe('AR******U CO******U');
    // An ending says a trade from eight letters on, and only at the end.
    expect(maskPersonName('TERAPIE LOGIESCU')).toBe('TE****E LO*****U');
    expect(maskPersonName('XALOGIE PATIESCU')).toBe('XA****E PA*****U');
  });
});

describe('maskPersonName', () => {
  it('shows the first two and the last character of a word, one star per hidden character', () => {
    expect(maskPersonName('TESTESCU FICTIV')).toBe('TE*****U FI***V');
    expect(maskPersonName('QARB')).toBe('QA*B');
  });

  it('shows the first and the last letter of a word of three', () => {
    expect(maskPersonName('TESTESCU QAB')).toBe('TE*****U Q*B');
    expect(maskPersonName('Qab-Testescu "XIW", TESTESCU')).toBe('Qa*********u "X*W", TE*****U');
    // One letter with its diacritic, in either way of writing it.
    expect(maskPersonName('ȘUȚ TESTESCU')).toBe('Ș*Ț TE*****U');
    expect(maskPersonName('S\u0326UT\u0326 TESTESCU')).toBe('Ș*Ț TE*****U');
  });

  it('shows a word of one or two letters whole, and one with no letter to hide', () => {
    expect(maskPersonName('AB C TESTESCU')).toBe('AB C TE*****U');
    expect(maskPersonName('A-B C.D TESTESCU')).toBe('A-B C.D TE*****U');
  });

  it("shows a company's legal form whole beside a hidden word, and any other word of three not", () => {
    for (const form of ['SRL', 'S.R.L.', 'snc', 'SCS', 'SCA', 'PFA']) {
      expect(maskPersonName(`QARBIN ${form}`)).toBe(`QA***N ${form}`);
    }
    expect(maskPersonName('QARBIN ALT DIN')).toBe('QA***N A*T D*N');
  });

  it.each([
    ['one short word', 'QAB'],
    ['two short words', 'QAB XIW'],
    ['one short word and a legal form', 'QAB PFA'],
    ['two short words and a legal form', 'QAB XIW P.F.A.'],
    ['two short words and a legal form written out', 'QAB XIW INTREPRINDERE INDIVIDUALĂ'],
    ["two short words and a company's legal form", 'QAB XIW S.R.L.'],
    ['short words between punctuation', '"QAB" (XIW), II'],
    ['short words and a number', 'QAB 9920654 XIW'],
    ['a longer word whose hidden characters are no letters', 'QA.-B XIW'],
    ['short words that are masked already', '"Q*B" X*W PFA'],
    ['a legal form alone', 'PERSOANA FIZICA AUTORIZATA'],
  ])('gives no name when no longer word of it is masked: %s', (_label, name) => {
    expect(maskPersonName(name)).toBeNull();
  });

  it('gives the masked name when one longer word of it is masked', () => {
    expect(maskPersonName('QAB XIWZ')).toBe('Q*B XI*Z');
    expect(maskPersonName('QAB QARBIN PFA')).toBe('Q*B QA***N PFA');
    expect(maskPersonName('QAB XIW TESTESCU PFA')).toBe('Q*B X*W TE*****U PFA');
  });

  it('keeps a name that is masked already, and masks it again to the same', () => {
    for (const served of [
      'Q*B TE*****U PFA',
      '"XI*Z", Q*B II',
      "D'****U X*W",
      'Te*****u Intreprinderea Familiala',
    ]) {
      expect(maskPersonName(served)).toBe(served);
    }
    // Masked elsewhere with its short words whole: they get their star.
    expect(maskPersonName('QAB TE*****U PFA')).toBe('Q*B TE*****U PFA');
  });

  it('shows a legal-form word whole, in any case, with or without dots or diacritics', () => {
    expect(maskPersonName('TESTESCU FICTIV QARBIN - INTREPRINDERE INDIVIDUALA')).toBe(
      'TE*****U FI***V QA***N - INTREPRINDERE INDIVIDUALA'
    );
    expect(maskPersonName('Şaţăbîn Î.I. persoană fizică autorizată')).toBe(
      'Şa****n Î.I. persoană fizică autorizată'
    );
    expect(maskPersonName('Testescu Intreprinderea Familiala')).toBe(
      'Te*****u Intreprinderea Familiala'
    );
    // A word that only resembles a legal form is a word like any other.
    expect(maskPersonName('TESTESCU AUTORIZAT')).toBe('TE*****U AU******T');
  });

  it('keeps the punctuation around a word and masks what is between', () => {
    expect(maskPersonName('"TESTESCU", FICTIV P.F.A.')).toBe('"TE*****U", FI***V P.F.A.');
    expect(maskPersonName('(TESTESCU)')).toBe('(TE*****U)');
  });

  it('removes every digit, then reads each run of white space as one space', () => {
    expect(maskPersonName('9920654 701233 TESTESCU QAB')).toBe('TE*****U Q*B');
    expect(maskPersonName(' TESTESCU  QAB\t١٢ ５ ')).toBe('TE*****U Q*B');
    expect(maskPersonName('TESTESCU2 FICTIV')).toBe('TE*****U FI***V');
  });

  it('removes every digit before the words are masked', () => {
    expect(maskPersonName('AB12CD')).toBe('AB*D');
    // A number written into a name: no digit of it is shown.
    expect(maskPersonName('TESTESCU000000 FICTIV')).toBe('TE*****U FI***V');
    // Digits only: nothing is left, so the caller's code stands in.
    expect(maskPersonName('000000')).toBeNull();
  });

  it('counts characters, not code units, on the composed form', () => {
    // S + combining cedilla is one letter once composed.
    expect(maskPersonName('S\u0327QABIN')).toBe('\u015EQ***N');
    // A ligature is one character and is not read as its letters.
    expect(maskPersonName('ﬁZICA')).toBe('ﬁZ**A');
  });

  it('gives null when nothing is left to show', () => {
    expect(maskPersonName('1234 5678')).toBeNull();
    expect(maskPersonName('٣٤ ５')).toBeNull();
    expect(maskPersonName('   ')).toBeNull();
    expect(maskPersonName('')).toBeNull();
    expect(maskPersonName(null)).toBeNull();
  });

  it('is stable: masking a masked name changes nothing', () => {
    for (const name of ['TESTESCU FICTIV PFA', '"TESTESCU", FICTIV P.F.A.', 'Şaţăbîn Î.I.']) {
      const once = maskPersonName(name);
      expect(maskPersonName(once)).toBe(once);
    }
  });
});
