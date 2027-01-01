/**
 * Shared Kernel — the served name of a natural-person form.
 *
 * A sole trader, an individual enterprise, a family enterprise or an individual
 * practice is registered under a person's own name. Its profile stays public and its name is served
 * masked on every surface. Three pure functions hold the whole rule:
 *
 *  - `isNaturalPersonCode`: whether what the editions record for a code can be
 *    a natural person's;
 *  - `isNaturalPersonForm`: the part of it that a profile says by itself;
 *  - `maskPersonName`: how such a name is written.
 *
 * Nothing here reads or logs. The facts the rule takes come from the registry
 * editions: the published one and every sealed one. A code of the platform's
 * list of persons' codes needs no rule: the list says it
 * (`shell/repo/natural-person-form-repo` reads both).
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
/** The words of a natural person's form, and the companies' forms. */
const LEGAL_FORM =
  /^(?:INTREPRINDEREA?|INDIVIDUALA|FAMILIALA|P\.?F\.?A\.?|[API]\.?F\.?|I\.?I\.?|PERSOANA|FIZICA|AUTORIZATA|S\.?(?:R\.?L|N\.?C|C\.?S|C\.?A|C|A)\.?)$/u;

/**
 * The words that say what an individual practice is (a doctor's, a notary's, an
 * architect's) or its trade, as `listedAs` writes them.
 */
const PRACTICE_WORDS: ReadonlySet<string> = new Set([
  ...['CABINET', 'CABINETUL', 'BIROU', 'BIROUL', 'INDIVIDUAL', 'CMI', 'PFI'],
  ...['MEDICAL', 'MEDICALA', 'MEDICINA', 'FAMILIEI', 'GENERALA', 'INTERNA', 'MUNCII', 'SANATATE'],
  ...['SPECIALIST', 'SPECIALITATE', 'SPECIALITATEA', 'PSIHIATRIE'],
  ...['STOMATOLOGIC', 'STOMATOLOGICA', 'STOMATOLOGIE', 'DENTAR', 'DENTARA'],
  ...['PSIHOLOG', 'PSIHOLOGIC', 'PSIHOLOGIE', 'LOGOPED', 'KINETOTERAPIE', 'RADIOLOGIE'],
  ...['VETERINAR', 'VETERINARA', 'ASISTENTA', 'SOCIALA'],
  ...['NOTARIAL', 'JUDECATORESC', 'AVOCATURA', 'MEDIATOR', 'INSOLVENTA'],
  ...['ARHITECTURA', 'CADASTRU', 'EXPERTIZA', 'EVALUATOR', 'EVALUARE'],
  ...['CONTABIL', 'CONTABILA', 'CONTABILITATE'],
]);
/** A trade by its ending, from eight letters on: also one no list has, or a misspelled one. */
const TRADE = /^(?=[A-Z]{8})[A-Z]*(?:LOGIE|IATRIE|TERAPIE|GRAFIE|PATIE)$/u;
/** Such words that can be a surname too: they say it only beside another word of a practice. */
const PRACTICE_WORDS_OR_SURNAMES: ReadonlySet<string> = new Set([
  ...[
    'NOTAR',
    'PUBLIC',
    'EXECUTOR',
    'AVOCAT',
    'FAMILIE',
    'EXPERT',
    'MEDIC',
    'MEDICA',
    'DOCTOR',
    'PRIMAR',
  ],
]);
const withoutDots = (listed: string): string => listed.replace(/\./gu, '');
const saysPractice = (listed: string): boolean => {
  const word = withoutDots(listed);
  return PRACTICE_WORDS.has(word) || TRADE.test(word);
};
const saysPracticeOrSurname = (listed: string): boolean =>
  PRACTICE_WORDS_OR_SURNAMES.has(withoutDots(listed));
/** The short words between them. */
const PRACTICE_LINK = /^(?:DE|SI)$/u;

/** A core as the word lists write it; empty when it has more than ASCII letters and dots then. */
const listedAs = (core: string): string => {
  const base = romanianBase(core);
  return /^[A-Za-z.]+$/u.test(base) ? base.toUpperCase() : '';
};

const coreOf = (word: string): string => WORD_PARTS.exec(word)?.[2] ?? word;

/** Which words of one name say what it is, and so name no one. */
interface NameWords {
  /** The name is a practice's: it has a word that says so. */
  readonly practice: boolean;
  /** It has two of them, so one that can be a surname is none here. */
  readonly practiceTwice: boolean;
  /** The letters of a practice's abbreviation written with spaces: `C M I`, `P F I`. */
  readonly letters: string;
}

/** A name without its digits, in one spelling of letters and white space. */
const plainOf = (name: string): string =>
  name
    .replace(/\p{Nd}/gu, '')
    .normalize('NFC')
    .replace(WHITE_SPACE, ' ')
    .replace(/^ +| +$/gu, '');

const wordsOf = (name: string): NameWords => {
  // A word that is masked already is on no list.
  const cores = plainOf(name)
    .split(' ')
    .map((word) => (word.includes('*') ? '' : withoutDots(listedAs(coreOf(word)))));
  const spaced = ['C M I', 'P F I'].filter((letters) =>
    ` ${cores.join(' ')} `.includes(` ${letters} `)
  );
  const sure = spaced.length + cores.filter((core) => saysPractice(core)).length;
  const all = sure + cores.filter((core) => saysPracticeOrSurname(core)).length;
  return { practice: sure > 0 || all > 1, practiceTwice: all > 1, letters: spaced.join(' ') };
};

const isKept = (core: string, name: NameWords): boolean => {
  const listed = listedAs(core);
  return (
    LEGAL_FORM.test(listed) ||
    saysPractice(listed) ||
    (name.practiceTwice && saysPracticeOrSurname(listed)) ||
    (listed.length === 1 && name.letters.includes(listed))
  );
};

/** Short words that name no one: `CABINET DE AVOCAT DR. ...`. With a dot between, they are initials. */
const SHORT_WORD = /^(?:DE|SI|DR)$/u;
const LETTER = /\p{Alphabetic}/u;
/** What stands for every hidden letter, however many there are. */
const HIDDEN = '***';

interface ServedWord {
  readonly text: string;
  readonly hidden: boolean;
}

/**
 * The first letter and three stars. A word with a star in it is masked already, in this form or an
 * older one: read without its stars, so that it takes this form once and then keeps it.
 */
const serveWord = (word: string, name: NameWords): ServedWord => {
  const parts = WORD_PARTS.exec(word.replace(/\*/gu, ''));
  const core = parts?.[2] ?? '';
  const first = LETTER.exec(core)?.[0];
  const stays = SHORT_WORD.test(listedAs(core)) || isKept(core, name);
  if (first === undefined || (stays && !word.includes('*'))) return { text: word, hidden: false };
  return { text: `${parts?.[1] ?? ''}${first}${HIDDEN}${parts?.[3] ?? ''}`, hidden: true };
};

/** One word as the mask shows it in the given name. */
export const maskPersonWord = (word: string, name: string): string =>
  serveWord(word.normalize('NFC'), wordsOf(name)).text;

/** The name is an individual practice's, by the words that say so. */
export const isPracticeName = (name: string): boolean => wordsOf(name).practice;

/** A word of the given name that names no one: of a legal form, or of what a practice is. */
export const isKeptPersonWord = (word: string, name: string): boolean => {
  const core = coreOf(plainOf(word));
  const words = wordsOf(name);
  return isKept(core, words) || (words.practice && PRACTICE_LINK.test(listedAs(core)));
};

/**
 * A person's name as served. Procurement's views mask names in the database
 * (`procurement_v3.mask_person_name`); this is the API's mask, for every name
 * it serves itself. Both give the same text for every name.
 *
 *  - in Unicode NFC, every decimal digit is removed, every run of white space
 *    is read as one space, and the text is trimmed; an empty result is null;
 *  - every word shows its first letter and three stars, whatever its length:
 *    `Q*** T***`. The characters before its first and after its last letter
 *    are kept;
 *  - a word that says what the name is stays whole: a legal-form word
 *    (intreprindere(a), individuala, familiala, PFA, PF, AF, II, IF, persoana,
 *    fizica, autorizata, SRL, SNC, SCS, SCA, SC, SA; any case, with or without Romanian
 *    diacritics or dots), a word of an individual practice (`PRACTICE_WORDS`,
 *    `TRADE`; one that can be a surname only beside another of them), and
 *    DE, SI, DR;
 *  - when no word is hidden by that, the name names no one: the result is null.
 *
 * Masking a masked name changes nothing, and a name masked in an older form
 * gives what its full name gives. Two people can have the same masked name.
 */
export const maskPersonName = (name: string | null): string | null => {
  if (name === null) return null;
  const plain = plainOf(name);
  if (plain === '') return null;
  const kinds = wordsOf(plain);
  const words = plain.split(' ').map((word) => serveWord(word, kinds));
  return words.some((word) => word.hidden) ? words.map((word) => word.text).join(' ') : null;
};

/** The words of a name that `maskPersonName` hides, as the name writes them. */
export const hiddenPersonWords = (name: string): readonly string[] => {
  const plain = plainOf(name);
  const kinds = wordsOf(plain);
  return plain.split(' ').filter((word) => serveWord(word, kinds).hidden);
};
