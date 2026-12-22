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
/** The words of a natural person's form, and the companies' forms of three letters. */
const LEGAL_FORM =
  /^(?:INTREPRINDEREA?|INDIVIDUALA|FAMILIALA|P\.?F\.?A\.?|I\.?I\.?|I\.?F\.?|PERSOANA|FIZICA|AUTORIZATA|S\.?(?:R\.?L|N\.?C|C\.?S|C\.?A)\.?)$/u;

/** A legal-form word: only ASCII letters and dots once the Romanian letters are read as their base. */
const isLegalFormWord = (core: string): boolean => {
  const base = romanianBase(core);
  return /^[A-Za-z.]+$/u.test(base) && LEGAL_FORM.test(base.toUpperCase());
};

const LETTER = /^\p{Alphabetic}$/u;
const NOT_A_LETTER = /\P{Alphabetic}+/gu;
const lettersOf = (text: string): string => text.replace(NOT_A_LETTER, '');
/** A longer word that is masked already: its first two characters, its stars, its last one. */
const MASKED_LONGER_WORD = /^[^*]{2}\*+[^*]$/u;

interface ServedWord {
  readonly text: string;
  /** It has more than three characters, and letters of it are hidden. */
  readonly hidesLonger: boolean;
}

const serveWord = (word: string): ServedWord => {
  const parts = WORD_PARTS.exec(word);
  const before = parts?.[1] ?? '';
  const core = parts?.[2] ?? word;
  const after = parts?.[3] ?? '';
  const characters = Array.from(core);
  const [first = '', second = '', last = ''] = characters;
  if (characters.length < 3 || isLegalFormWord(core)) return { text: word, hidesLonger: false };
  if (characters.length === 3) {
    // A star for a character that is no letter would hide nothing.
    const text = LETTER.test(second) ? `${before}${first}*${last}${after}` : word;
    return { text, hidesLonger: false };
  }
  const served = `${first}${second}${'*'.repeat(characters.length - 3)}${characters.at(-1) ?? ''}`;
  return {
    text: `${before}${served}${after}`,
    hidesLonger: lettersOf(core) !== lettersOf(served) || MASKED_LONGER_WORD.test(core),
  };
};

/** One word as the mask shows it in a name. */
export const maskPersonWord = (word: string): string => serveWord(word.normalize('NFC')).text;

/**
 * A person's name as served. Procurement's views mask names in the database
 * (`procurement_v3.mask_person_name`); this is the API's mask, for every name
 * it serves itself.
 *
 *  - in Unicode NFC, every decimal digit is removed, every run of white space
 *    is read as one space, and the text is trimmed; an empty result is null;
 *  - per word, the characters before its first and after its last letter or
 *    digit are kept; a core of 1 or 2 characters is shown whole, and so is a
 *    legal-form word (intreprindere(a), individuala, familiala, PFA, II, IF,
 *    persoana, fizica, autorizata, SRL, SNC, SCS, SCA; any case, with or
 *    without Romanian diacritics or dots); a core of 3 shows its first and last
 *    letter with a `*` between them; any other core shows its first 2
 *    characters, one `*` per hidden character, and its last character;
 *  - when no word of more than 3 characters is masked by that (the name has
 *    only short words and legal-form words), the name is easy to read or to
 *    guess: the result is null.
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
  const words = plain.split(' ').map(serveWord);
  return words.some((word) => word.hidesLonger) ? words.map((word) => word.text).join(' ') : null;
};
