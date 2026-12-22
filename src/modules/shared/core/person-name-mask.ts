/**
 * Shared Kernel — the served name of a natural-person form.
 *
 * A sole trader, an individual enterprise or a family enterprise is registered
 * under a person's own name. Its profile stays public and its name is served
 * masked on every surface. Two pure functions hold the whole rule:
 *
 *  - `isNaturalPersonForm`: which registry forms are read as a natural
 *    person's;
 *  - `maskPersonName`: how such a name is written.
 *
 * Nothing here reads or logs. The facts the rule takes come from the registry
 * editions: the published one and every sealed one
 * (`shell/repo/natural-person-form-repo`).
 */

/** What one registry edition says about one code. */
export interface RegistryForm {
  readonly eligibilityReason: string | null;
  readonly legalForm: string | null;
}

/** The eligibility reason the registry edition gives a natural-person form. */
const NATURAL_PERSON_REASON = 'natural_person_form';

/** The legal forms a natural person registers under, as the registry edition writes them. */
export const NATURAL_PERSON_LEGAL_FORMS: readonly string[] = ['AF', 'IF', 'II', 'PF', 'PFA'];

/**
 * The registry form is, or can be, a natural person's: its name is served masked.
 *
 * It can be one when the profile shows no form and is not eligible (it gives a
 * reason): the code is recorded under more than one form, or under none, and
 * nothing says that it is not a person's.
 */
export const isNaturalPersonForm = (form: RegistryForm): boolean =>
  form.eligibilityReason === NATURAL_PERSON_REASON ||
  (form.legalForm === null
    ? form.eligibilityReason !== null
    : NATURAL_PERSON_LEGAL_FORMS.includes(form.legalForm));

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
 *    per hidden character, and its last character.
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
  return plain.split(' ').map(maskWord).join(' ');
};
