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

import cases from '../../fixtures/person-name-mask/cases.json' with { type: 'json' };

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
  it('is a word as the mask shows it in a name', () => {
    const words = ['QARBIN', 'QAB', 'QA', 'Q', 'PFA', 'Q*B', 'S\u0326UT\u0326', '-'];
    expect(words.map((word) => maskPersonWord(word, 'QAB QA'))).toEqual([
      ...['Q***', 'Q***', 'Q***', 'Q***', 'PFA', 'Q***', 'Ș***', '-'],
    ]);
  });

  it('reads a word that can be a surname as its name does', () => {
    expect(maskPersonWord('notar', 'NOTAR PUBLIC QARBIN')).toBe('notar');
    expect(maskPersonWord('notar', 'NOTAR QARBIN PFA')).toBe('n***');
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
    ['CABINET MEDICAL INDIVIDUAL QARBIN TESTA', 'CABINET MEDICAL INDIVIDUAL Q*** T***'],
    [
      'Cabinetul Medical de Medicina Familiei Testescu',
      'Cabinetul Medical de Medicina Familiei T***',
    ],
    ['CABINET STOMATOLOGIC DR. QARBIN', 'CABINET STOMATOLOGIC DR. Q***'],
    ['C.M.I. QARBIN', 'C.M.I. Q***'],
    ['CMI Dr. Testescu Qab', 'CMI Dr. T*** Q***'],
    ['QARBIN TESTA PFI', 'Q*** T*** PFI'],
    ['BIROU NOTARIAL TESTESCU', 'BIROU NOTARIAL T***'],
    ['BIROUL EXECUTORULUI JUDECATORESC QARBIN', 'BIROUL E*** JUDECATORESC Q***'],
    ['EXECUTOR JUDECĂTORESC QARBIN', 'EXECUTOR JUDECĂTORESC Q***'],
    ['NOTAR PUBLIC QARBIN', 'NOTAR PUBLIC Q***'],
    ['CABINET DE AVOCAT QARBIN', 'CABINET DE AVOCAT Q***'],
    ['BIROU INDIVIDUAL DE ARHITECTURĂ QARBIN', 'BIROU INDIVIDUAL DE ARHITECTURĂ Q***'],
    ['CABINET DE ASISTENȚĂ SOCIALĂ QARBIN', 'CABINET DE ASISTENȚĂ SOCIALĂ Q***'],
    ['EXPERT CONTABIL QARBIN', 'EXPERT CONTABIL Q***'],
    ['Expertiză contabilă Testescu', 'Expertiză contabilă T***'],
    ['MEDIC VETERINAR DR. QARBIN', 'MEDIC VETERINAR DR. Q***'],
    ['ASISTENȚĂ VETERINARĂ QARBIN', 'ASISTENȚĂ VETERINARĂ Q***'],
    ['MEDICINA MUNCII DOCTOR QARBIN', 'MEDICINA MUNCII DOCTOR Q***'],
    ['CABINET MEDICAL DOCTOR QARBIN', 'CABINET MEDICAL DOCTOR Q***'],
    ['CABINET MEDIC PRIMAR QARBIN', 'CABINET MEDIC PRIMAR Q***'],
    ['ASISTENȚĂ MEDICALĂ DE SPECIALITATE QARBIN', 'ASISTENȚĂ MEDICALĂ DE SPECIALITATE Q***'],
    ['SĂNĂTATE ȘI MEDICINĂ INTERNĂ QARBIN', 'SĂNĂTATE ȘI MEDICINĂ INTERNĂ Q***'],
    ['ASISTENTA MEDICA SPECIALITATEA QARBIN', 'ASISTENTA MEDICA SPECIALITATEA Q***'],
    // A trade by its ending, also misspelled.
    ['CABINET MEDICAL PEDRIATRIE QARBIN', 'CABINET MEDICAL PEDRIATRIE Q***'],
    ['CARDIOLOGIE, ECOGRAFIE QARBIN', 'CARDIOLOGIE, ECOGRAFIE Q***'],
    ['FIZIOTERAPIE HOMEOPATIE QARBIN', 'FIZIOTERAPIE HOMEOPATIE Q***'],
    ['PSIHOLOG SPECIALIST LOGOPED QARBIN', 'PSIHOLOG SPECIALIST LOGOPED Q***'],
    ['INSOLVENȚĂ, EVALUARE ȘI CADASTRU QARBIN', 'INSOLVENȚĂ, EVALUARE ȘI CADASTRU Q***'],
    ['EVALUATOR MEDIATOR CONTABILITATE QARBIN', 'EVALUATOR MEDIATOR CONTABILITATE Q***'],
    ['PSIHIATRIE RADIOLOGIE KINETOTERAPIE QARBIN', 'PSIHIATRIE RADIOLOGIE KINETOTERAPIE Q***'],
    ['CABINET MEDICINA GENERALĂ QARBIN', 'CABINET MEDICINA GENERALĂ Q***'],
    ['CABINET DE AVOCATURĂ ȘI PSIHOLOGIE QARBIN', 'CABINET DE AVOCATURĂ ȘI PSIHOLOGIE Q***'],
  ])('stay whole beside a hidden name: %s', (name, served) => {
    expect(maskPersonName(name)).toBe(served);
    expect(maskPersonName(served)).toBe(served);
  });

  it('alone name no one: there is no name to serve', () => {
    for (const name of ['CABINET MEDICAL INDIVIDUAL', 'NOTAR PUBLIC', 'CABINET DE AVOCAT DR.']) {
      expect(maskPersonName(name)).toBeNull();
    }
  });

  it('that can be a surname are hidden in a name with no other word of a practice', () => {
    const known = ['NOTAR', 'AVOCAT', 'PUBLIC', 'EXECUTOR', 'FAMILIE'];
    for (const word of [...known, 'EXPERT', 'MEDIC', 'DOCTOR', 'PRIMAR', 'MEDICA']) {
      const hidden = maskPersonName(`${word} QARBIN PFA`);
      expect(hidden).not.toContain(word);
      expect(hidden).toContain('Q*** PFA');
      expect(maskPersonName(`CABINET ${word} QARBIN`)).toBe(`CABINET ${word} Q***`);
    }
    // DE and SI stand in any name: they make no practice of it.
    expect(maskPersonName('NOTAR DE QARBIN')).toBe('N*** DE Q***');
  });

  it('are read as whole words only', () => {
    expect(maskPersonName('MEDICALESCU CABINETA')).toBe('M*** C***');
    expect(maskPersonName('ARHITECTU CONTABILU')).toBe('A*** C***');
    // An ending says a trade from eight letters on, and only at the end.
    expect(maskPersonName('TERAPIE LOGIESCU')).toBe('T*** L***');
    expect(maskPersonName('XALOGIE PATIESCU')).toBe('X*** P***');
  });
});

describe('maskPersonName', () => {
  /** The platform's database masks names too: its test reads the same list, so both give one form. */
  it.each(cases)('serves $name as $mask', ({ name, oldMask, mask }) => {
    expect(maskPersonName(name)).toBe(mask);
    // Masked before, in the older form or in this one: the same again.
    if (oldMask !== null) expect(maskPersonName(oldMask)).toBe(mask);
    if (mask !== null) expect(maskPersonName(mask)).toBe(mask);
  });

  it('shows one letter of a hidden word and no length', () => {
    for (const letters of ['Q', 'QA', 'QAB', 'QARBIN', 'QARBINESCU', 'QARBIN-TESTESCU']) {
      expect(maskPersonName(`${letters} PFA`)).toBe('Q*** PFA');
    }
  });

  it('reads any white space as one space and the digits of any script as none', () => {
    expect(maskPersonName(' TESTESCU  QAB\t١٢ ５ ')).toBe('T*** Q***');
    expect(maskPersonName('TESTESCU000000 FICTIV')).toBe('T*** F***');
  });

  it('counts characters, not code units, on the composed form', () => {
    // S + combining cedilla is one letter once composed.
    expect(maskPersonName('S\u0327QABIN')).toBe('\u015E***');
    // A ligature is one character and is not read as its letters.
    expect(maskPersonName('ﬁZICA')).toBe('ﬁ***');
    expect(maskPersonName('\u{10400}QAB')).toBe('\u{10400}***');
  });

  it('gives null when nothing is left to show', () => {
    for (const name of ['1234 5678', '٣٤ ５', '   ', '', '- "" &', '***', null]) {
      expect(maskPersonName(name)).toBeNull();
    }
  });
});
