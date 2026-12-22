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

/**
 * MIPE sometimes puts the same beneficiary's name in the project title or in
 * a misfiled type field. Match the complete name, even if reordered or
 * separated in the second field. An adjacent pair of full-length name
 * tokens also catches source titles that omit part of a compound name.
 */
export function maskRepeatedBeneficiaryName(
  text: string | null,
  name: string,
  mask: { readonly name: (name: string) => string | null; readonly word: (word: string) => string }
): string | null {
  if (typeof text !== 'string') return text;
  const nameWords = fold(name).trim().replace(PERSON_FORM_MARKER, '').match(WORD) ?? [];
  if (nameWords.length === 0) return text;

  const titleWords = Array.from(text.matchAll(WORD), ([word]) => fold(word));
  const remaining = [...titleWords];
  const fullName = nameWords.every((word) => {
    const index = remaining.indexOf(word);
    if (index === -1) return false;
    remaining.splice(index, 1);
    return true;
  });
  const names = new Set(nameWords);
  const hits = titleWords.map((word) => names.has(word) && word.length > 3);
  // A name of only short words has no masked form (`mask.name` gives none): its words are hidden whole.
  const maskWord = mask.name(name) === null ? () => '***' : mask.word;
  let index = 0;
  return text.replace(WORD, (word) => {
    const current = index++;
    const partialPair =
      hits[current] === true && (hits[current - 1] === true || hits[current + 1] === true);
    return (fullName && names.has(fold(word))) || partialPair ? maskWord(word) : word;
  });
}
