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

/**
 * "persoana fizica" in its forms, in either case, with or without a comma, directly before a capital
 * letter: a name follows.
 */
const NAMED_PERSON =
  /(?<![\p{L}\p{N}])[Pp][Ee][Rr][Ss][Oo][Aa][Nn](?:[Aa]|[Ee]|[Ee][Ii]|[Ee][Ll][Ee]|[Ee][Ll][Oo][Rr])\s+[Ff][Ii][Zz][Ii][Cc][AaEe](?!\p{L})\s*(?:,\s*)?\p{Lu}/u;

/** Whether a free text goes on to name a person. */
export const namesPerson = (text: string): boolean =>
  NAMED_PERSON.test(text.normalize('NFD').replace(/\p{M}/gu, ''));

/** The parties of a name field: a cell of the source can hold one on each line. */
export const partiesOf = (name: string): readonly string[] =>
  name
    .split(/[\r\n\v\f\u0085\u2028\u2029]+/u)
    .map((line) => line.trim())
    .filter((line) => line !== '');

/**
 * Whether a beneficiary without a served code is a person: it is, unless its name or its type is an
 * organization's. Without a name only the type can say so. Of several parties each one's own name
 * must say so: the type is that of one of them.
 */
export const isUncodedPerson = (name: string | null, type: string | null): boolean => {
  if (name === null) return isPnrrNaturalPersonType(type);
  const parties = partiesOf(name);
  return parties.length > 1
    ? !parties.every(hasPnrrOrganizationMarker)
    : !hasPnrrOrganizationMarker(name) && !isPnrrOrganizationType(type);
};

/**
 * The title of a contract as served when its beneficiary is a person without a code: withheld whole,
 * with its reason. A blank title is no title.
 */
export const titleOfUncodedPerson = (
  title: string | null
): { readonly contractTitle: string | null; readonly contractTitleWithheld: 'privacy' | null } =>
  title === null || title.trim() === ''
    ? { contractTitle: title, contractTitleWithheld: null }
    : { contractTitle: null, contractTitleWithheld: 'privacy' };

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

/** The words of a practice after which a title's capitalised words are hidden. */
const TITLE_MARKERS: ReadonlySet<string> = new Set([
  ...['CMI', 'DR', 'DOCTOR'],
  ...['CABINET', 'CABINETUL', 'CABINETULUI', 'CABINETE', 'CABINETELE', 'CABINETELOR'],
]);
const TITLE_BREAKS: ReadonlySet<string> = new Set([...JOINING_WORDS, 'IN', 'PRIN', 'PENTRU']);
/** A word, or a mark that ends the rule. */
const TITLE_PART = /[,()[\]]|\p{L}[\p{L}\p{M}]*/gu;
/** The most words hidden after one of them. */
const NAME_WORDS = 4;

/**
 * The words of a title that are hidden by their place, as their numbers: the capitalised ones after a
 * marker, until a joining word, a comma, a bracket or a word in small letters.
 */
const hiddenByPlace = (title: string, stays: (word: string) => boolean): ReadonlySet<number> => {
  const named = new Set<number>();
  let left = 0;
  let index = 0;
  let letters = '';
  for (const [part] of title.matchAll(TITLE_PART)) {
    if (/^[,()[\]]$/u.test(part)) {
      left = 0;
      continue;
    }
    const at = index++;
    const word = fold(part);
    // `C.M.I.` is read letter by letter.
    letters = word.length === 1 ? letters + word : '';
    if (TITLE_MARKERS.has(word) || letters.endsWith('CMI')) left = NAME_WORDS;
    else if (left === 0 || stays(word)) continue;
    else if (TITLE_BREAKS.has(word) || !/^\p{Lu}/u.test(part)) left = 0;
    else if (word.length > 2) {
      named.add(at);
      left--;
    }
  }
  return named;
};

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
 *
 * In a title a word is hidden by its place too (`hiddenByPlace`), but for the row's own places.
 *
 * @param places the row's own places, when the text is a title; left out for any other text
 */
export function maskRepeatedBeneficiaryName(
  text: string | null,
  name: string,
  mask: RepeatedNameMask,
  places?: readonly (string | null)[]
): string | null {
  if (typeof text !== 'string') return text;
  // The phrase of the form first: a part of it can be written against the name.
  const own =
    withoutForm(name)
      .split(/\s+/u)
      .filter((word) => !mask.kept(word, name))
      .join(' ')
      .match(WORD) ?? [];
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

  /** With the word beside it: one that can be a surname says it next to a practice's name. */
  const saysWhatItIs = (word: string): boolean =>
    !JOINING_WORDS.has(word) && mask.kept(word, `${name} ${word}`);
  const isHit = (word: string): boolean =>
    persons.has(word) && word.length > 2 && !JOINING_WORDS.has(word);
  /** Beside it, a word of the person's is meant as one. */
  const pointsAtName = (word: string): boolean =>
    isHit(word) ||
    (word.length > 3 && whole.has(word)) ||
    (practice && ADDRESS_WORDS.has(word)) ||
    (practice && saysWhatItIs(word));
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

  const shown = new Set(['PNRR', ...(fold(places?.join(' ') ?? '').match(WORD) ?? [])]);
  const named =
    places === undefined
      ? new Set<number>()
      : hiddenByPlace(text, (word) => shown.has(word) || saysWhatItIs(word));

  // A name of only short words has no masked form: its words are hidden whole.
  const maskWord = mask.name(name) === null ? () => '***' : (word: string) => mask.word(word, name);
  let index = 0;
  return text.replace(WORD, (word) => {
    const current = index++;
    const folded = fold(word);
    if (named.has(current)) return maskWord(word);
    if (!persons.has(folded) || (practice && folded === 'DR')) return word;
    const beside = isHit(folded) && (besideName(current, -1) || besideName(current, 1));
    return fullName || beside || (practice && folded.length > 3) ? maskWord(word) : word;
  });
}
