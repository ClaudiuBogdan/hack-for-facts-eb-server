/**
 * Shared Kernel — the served name of a natural-person form.
 *
 * A sole trader, an individual enterprise or a family enterprise is registered
 * under a person's own name. Its profile stays public and its name is served
 * masked on every surface. Three pure functions hold the whole rule:
 *
 *  - `isNaturalPersonCode`: whether what the editions record for a code can be
 *    a natural person's;
 *  - `isNaturalPersonForm`: the part of it that a profile says by itself;
 *  - `maskPersonName`: how such a name is written.
 *
 * Nothing here reads or logs. The facts the rule takes come from the registry
 * editions: the published one and every sealed one
 * (`shell/repo/natural-person-form-repo`).
 */

/** What the profile of one code in one registry edition shows. */
export interface RegistryForm {
  readonly eligibilityReason: string | null;
  readonly legalForm: string | null;
}

/** What one registry edition records for one code. */
export interface RegistryRecord extends RegistryForm {
  /** The edition is the one served now. */
  readonly served: boolean;
  /**
   * The forms the edition's rows record for the code. Null when they were not
   * read, because every row records the form the profile shows.
   */
  readonly recordedForms: readonly string[] | null;
}

/**
 * The eligibility reasons that name no company's form: the form is a natural
 * person's, or one the platform does not know.
 */
const MASKED_NAME_REASONS: readonly string[] = ['natural_person_form', 'legal_form_unknown_code'];

/** The legal forms a natural person registers under, as the registry edition writes them. */
export const NATURAL_PERSON_LEGAL_FORMS: readonly string[] = ['AF', 'IF', 'II', 'PF', 'PFA'];

/**
 * Every other legal form the platform knows, as the edition builder lists them:
 * the legal persons', then those it leaves unverified (cooperatives, branches).
 */
export const COMPANY_LEGAL_FORMS: readonly string[] = [
  ...['GEIE', 'GIE', 'INCD', 'RA', 'SA', 'SC', 'SCA', 'SCE', 'SCS', 'SE', 'SNC', 'SRL'],
  ...['ALT', 'CA', 'N/A', 'OC', 'OC1', 'OC2', 'OC3', 'OC4', 'OC5', 'OC6', 'OC7', 'OCC', 'OCM'],
  'OCR',
];

/** A form as it is compared: without white space, in upper case; empty when there is none. */
const comparable = (form: string | null): string => (form ?? '').replace(/\s+/gu, '').toUpperCase();

/**
 * The profile alone says that the name is served masked. A profile that shows
 * no form does not say which ones were recorded: `isNaturalPersonCode` does.
 */
export const isNaturalPersonForm = (form: RegistryForm): boolean =>
  (form.eligibilityReason !== null && MASKED_NAME_REASONS.includes(form.eligibilityReason)) ||
  NATURAL_PERSON_LEGAL_FORMS.includes(comparable(form.legalForm));

/** A row under a form that is not a known company's, whatever the other rows record. */
const recordsAnotherForm = (record: RegistryRecord): boolean =>
  record.recordedForms === null
    ? // Not read though the profile shows no form: nothing says which form it is.
      record.legalForm === null
    : record.recordedForms.some((form) => !COMPANY_LEGAL_FORMS.includes(comparable(form)));

const recordsNoForm = (record: RegistryRecord): boolean =>
  record.legalForm === null && record.recordedForms?.length === 0;

/**
 * What the editions record for one code is, or can be, a natural person's: its
 * name is served masked.
 *  - One edition that says so is enough, by the profile or by one row, whatever
 *    the others record.
 *  - No form at all says nothing, so it can be one. The edition served now
 *    decides that; the others do for a code the served one does not have.
 *
 * @param records one per edition that has the code; none: nothing is a person's
 */
export const isNaturalPersonCode = (records: readonly RegistryRecord[]): boolean => {
  if (records.some((record) => isNaturalPersonForm(record) || recordsAnotherForm(record))) {
    return true;
  }
  const served = records.filter((record) => record.served);
  return (served.length > 0 ? served : records).some(recordsNoForm);
};

/** Decimal digits of four other scripts, each block read as 0-9. */
const TRANSLATED_DIGIT = /[٠-٩۰-۹०-९０-９]/gu;
const DIGIT_BLOCKS = [0x0660, 0x06f0, 0x0966, 0xff10];

const translateDigits = (value: string): string =>
  value.replace(TRANSLATED_DIGIT, (digit) => {
    const point = digit.codePointAt(0) ?? 0;
    const base = DIGIT_BLOCKS.find((start) => point >= start && point <= start + 9);
    return String(point - (base ?? point));
  });

const ROMANIAN_LETTERS = 'ĂăÂâÎîȘșŞşȚțŢţ';
const ROMANIAN_BASES = 'AaAaIiSsSsTtTt';
const ROMANIAN_LETTER = /[ĂăÂâÎîȘșŞşȚțŢţ]/gu;

/** Each Romanian letter with a diacritic read as its base letter. */
const romanianBase = (value: string): string =>
  value.replace(
    ROMANIAN_LETTER,
    (letter) => ROMANIAN_BASES[ROMANIAN_LETTERS.indexOf(letter)] ?? letter
  );

const WHITE_SPACE = /\p{White_Space}+/gu;
/** A word as what is before its first letter or digit, its core, and what is after its last. */
const WORD_PARTS = /^([^\p{Alphabetic}0-9]*)(.*?)([^\p{Alphabetic}0-9]*)$/su;
const LEGAL_FORM =
  /^(?:INTREPRINDEREA?|INDIVIDUALA|FAMILIALA|P\.?F\.?A\.?|I\.?I\.?|I\.?F\.?|PERSOANA|FIZICA|AUTORIZATA)$/u;

/** A legal-form word: only ASCII letters and dots once the Romanian letters are read as their base. */
const isLegalFormWord = (core: string): boolean => {
  const base = romanianBase(core);
  return /^[A-Za-z.]+$/u.test(base) && LEGAL_FORM.test(base.toUpperCase());
};

const maskWord = (word: string): string => {
  const parts = WORD_PARTS.exec(word);
  const before = parts?.[1] ?? '';
  const core = parts?.[2] ?? word;
  const after = parts?.[3] ?? '';
  const characters = Array.from(core);
  if (characters.length <= 3 || isLegalFormWord(core)) return word;
  const hidden = '*'.repeat(characters.length - 3);
  return `${before}${characters.slice(0, 2).join('')}${hidden}${characters.at(-1) ?? ''}${after}`;
};

const NOT_A_LETTER = /\P{Alphabetic}+/gu;
/** A hidden part of a word that is masked already: two characters, its stars, its last one. */
const MASKED_ALREADY = /[^*]{2}\*+[^*]/u;

/** The word as served hides a letter of it, or it came with letters hidden. */
const hidesLetters = (word: string, served: string): boolean =>
  word.replace(NOT_A_LETTER, '') !== served.replace(NOT_A_LETTER, '') || MASKED_ALREADY.test(word);

/**
 * A person's name as served. Per word it is the form the procurement surfaces
 * serve a masked name in (`procurement_v3.mask_person_name`), written here so
 * a name reads the same on every surface. Every digit is removed first, as
 * `procurement_v3.mask_supplier_text` does for a supplier's name: a number
 * written into a name is no part of it.
 *
 *  - in Unicode NFC, every decimal digit is removed, every run of white space
 *    is read as one space, and the text is trimmed; an empty result is null;
 *  - per word, the characters before its first and after its last letter or
 *    digit are kept; a core of up to 3 characters is shown whole, and so is a
 *    legal-form word (intreprindere(a), individuala, familiala, PFA, II, IF,
 *    persoana, fizica, autorizata; any case, with or without Romanian
 *    diacritics or dots); any other core shows its first 2 characters, one `*`
 *    per hidden character, and its last character;
 *  - when that hides no letter of the whole name (it has only short words and
 *    legal-form words), the name would be readable in full: the result is null,
 *    as `procurement_v3.mask_supplier_text` gives none for a supplier.
 *
 * Characters are code points. Masking a masked name changes nothing.
 */
export const maskPersonName = (name: string | null): string | null => {
  if (name === null) return null;
  const plain = translateDigits(name.normalize('NFC'))
    .replace(/\p{Nd}/gu, '')
    .replace(WHITE_SPACE, ' ')
    .replace(/^ +| +$/gu, '');
  if (plain === '') return null;
  const words = plain.split(' ').map((word) => ({ word, served: maskWord(word) }));
  if (!words.some(({ word, served }) => hidesLetters(word, served))) return null;
  return words.map(({ served }) => served).join(' ');
};
