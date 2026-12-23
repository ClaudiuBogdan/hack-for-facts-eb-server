/** The MIPE beneficiary-type field uses several spellings for the same forms. */
const NATURAL_PERSON_TYPES = new Set([
  'PF',
  'PFA',
  'II',
  'IF',
  'AF',
  'PERSOANAFIZICA',
  'PERSOANAFIZICAAUTORIZATA',
  'INTREPRINDEREINDIVIDUALA',
  'INTREPRINDEREAINDIVIDUALA',
  'INTREPRINDEREFAMILIALA',
  'INTREPRINDEREAFAMILIALA',
]);

const fold = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toUpperCase();

/** A type as it is compared: its letters only, without accents, in upper case. */
const comparableType = (type: string): string => fold(type).replace(/[^A-Z]/gu, '');

export const isPnrrNaturalPersonType = (type: string | null): boolean =>
  typeof type === 'string' && NATURAL_PERSON_TYPES.has(comparableType(type));

/** The types MIPE gives to organizations that it lists without a fiscal code. */
const ORGANIZATION_TYPES = new Set(['UAT', 'SRL', 'ASOCIATIECOMPOSESORALA', 'COOPERATIVAAGRICOLA']);

export const isPnrrOrganizationType = (type: string | null): boolean =>
  typeof type === 'string' && ORGANIZATION_TYPES.has(comparableType(type));

const PERSON_FORM_MARKER =
  /\b(?:PERSOANA\s+FIZICA(?:\s+AUTORIZATA)?|INTREPRINDEREA?\s+(?:INDIVIDUALA|FAMILIALA)|P\s*\.?\s*F\s*\.?\s*A|P\s*\.\s*F|I\s*\.\s*[IF])\b|\b(?:PF|II|IF|AF)\.?$/gu;

/** Explicit form markers in a beneficiary label, including older observations with no type. */
export function hasPnrrNaturalPersonMarker(name: string): boolean {
  const folded = fold(name).trim();
  return folded.replace(PERSON_FORM_MARKER, '').length < folded.length;
}

/** MIPE also carries contradictory type cells for explicitly named legal bodies. */
const ORGANIZATION_FORM =
  /^(?:UNITATEA ADMINISTRATIV|U\.?A\.?T\.?|COMUNA|MUNICIPIUL|PRIMARIA|ORASUL|JUDETUL|CONSILIUL|REGIA NATIONALA|ASOCIATIA|ASOCIATIE|COMPOSESORATUL|COMPOSESORAT|OBSTEA|FUNDATIA|COOPERATIVA|PAROHIA|EPARHIA|BISERICA)\b|\b(?:S\.?\s*R\.?\s*L|SOCIETATEA|SOCIETATE|S\.?\s*A)\.?$/u;

export const hasPnrrOrganizationMarker = (name: string): boolean =>
  ORGANIZATION_FORM.test(fold(name).trim().replace(/\s+/gu, ' '));

const WORD = /\p{L}[\p{L}\p{M}]*/gu;

/** The kernel's mask, as the title of a contract needs it. */
export interface RepeatedNameMask {
  /** The name as served; null when it has only short words. */
  readonly name: (name: string) => string | null;
  /** A word as the mask shows it in the given name. */
  readonly word: (word: string, name: string) => string;
  /** A word of the given name that names no one: of a legal form, or of what a practice is. */
  readonly kept: (word: string, name: string) => boolean;
  /** The name is an individual practice's. */
  readonly practice: (name: string) => boolean;
}

/** Words that join others: no person's word alone, and no initial. */
const JOINING_WORDS: ReadonlySet<string> = new Set([
  ...['DE', 'SI', 'LA', 'CU', 'PE', 'DIN', 'CEL', 'CEA', 'CEI', 'LUI', 'SAU'],
]);

/** How a doctor is addressed: the name of a practice's owner follows it. */
const ADDRESS_WORDS: ReadonlySet<string> = new Set(['DR', 'DOCTOR']);

/** The abbreviations of a practice (`CMI`, `PFI`) written with spaces: three letters that name no one. */
const SPACED_ABBREVIATION = /\b(?:C\.?\s+M|P\.?\s+F)\.?\s+I\b/gu;

/** A name without the phrase of its form, which can stand against a word of the name. */
const withoutForm = (name: string): string =>
  fold(name).trim().replace(SPACED_ABBREVIATION, ' ').replace(PERSON_FORM_MARKER, '');

/**
 * MIPE sometimes puts the same beneficiary's name in the project title or in
 * a misfiled type field. The person's own words are hidden there; those that
 * say what the beneficiary is stay, and a title may leave them out or shorten
 * them. A word of the person's is hidden:
 *  - when the text has all of them, in any order. Initials need not be there,
 *    unless only one longer word is left: that can be an ordinary word;
 *  - beside another word of the name, past an initial between the two, for a
 *    text that omits part of a compound name;
 *  - for a practice, also beside any word that says what a practice is or that
 *    addresses a doctor, and one longer word alone: what is left of its name beside the person's can be a
 *    word of a trade, which the text need not have.
 */
export function maskRepeatedBeneficiaryName(
  text: string | null,
  name: string,
  mask: RepeatedNameMask
): string | null {
  if (typeof text !== 'string') return text;
  // The phrase of the form first: a part of it can be written against the name.
  const own =
    withoutForm(name)
      .split(/\s+/u)
      .filter((word) => !mask.kept(word, name))
      .join(' ')
      .match(WORD) ?? [];
  if (own.length === 0) return text;
  const persons = new Set(own);
  const whole = new Set(withoutForm(name).match(WORD) ?? []);
  const practice = mask.practice(name);

  const titleWords = Array.from(text.matchAll(WORD), ([word]) => fold(word));
  const remaining = [...titleWords];
  const longer = own.filter((word) => word.length > 2 && !JOINING_WORDS.has(word));
  const fullName = (longer.length > (practice ? 0 : 1) ? longer : own).every((word) => {
    const index = remaining.indexOf(word);
    if (index === -1) return false;
    remaining.splice(index, 1);
    return true;
  });

  const isHit = (word: string): boolean =>
    persons.has(word) && word.length > 2 && !JOINING_WORDS.has(word);
  /** Beside it, a word of the person's is meant as one. */
  const pointsAtName = (word: string): boolean =>
    isHit(word) ||
    (word.length > 3 && whole.has(word)) ||
    (practice && ADDRESS_WORDS.has(word)) ||
    // With the word beside it: one that can be a surname says it next to a practice's name.
    (practice && !JOINING_WORDS.has(word) && mask.kept(word, `${name} ${word}`));
  const isInitial = (word: string): boolean =>
    word.length <= 2 &&
    persons.has(word) &&
    !JOINING_WORDS.has(word) &&
    !(practice && ADDRESS_WORDS.has(word));
  const besideName = (from: number, step: 1 | -1): boolean => {
    let at = from + step;
    while (isInitial(titleWords[at] ?? 'NONE')) at += step;
    // An abbreviation with dots (`C.M.I.`) is read letter by letter: three of them are its word.
    const letters = titleWords.slice(
      ...(step === 1 ? [at, at + 3] : [Math.max(at - 2, 0), at + 1])
    );
    const abbreviation = letters.every((letter) => letter.length === 1) ? letters.join('') : '';
    return pointsAtName(titleWords[at] ?? '') || pointsAtName(abbreviation);
  };

  // A name of only short words has no masked form: its words are hidden whole.
  const maskWord = mask.name(name) === null ? () => '***' : (word: string) => mask.word(word, name);
  let index = 0;
  return text.replace(WORD, (word) => {
    const current = index++;
    const folded = fold(word);
    if (!persons.has(folded) || (practice && folded === 'DR')) return word;
    const beside = isHit(folded) && (besideName(current, -1) || besideName(current, 1));
    return fullName || beside || (practice && folded.length > 3) ? maskWord(word) : word;
  });
}
